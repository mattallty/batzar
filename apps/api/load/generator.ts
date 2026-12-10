import { setTimeout as sleep } from "node:timers/promises";
import { Agent as HttpAgent, request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import WebSocket from "ws";
import { z } from "zod";
import { mintIdentityAssertion } from "../src/identity/tokens.ts";
import { claimedLifetimeMs } from "../src/identity/policy.ts";
import { Recorder } from "./metrics.ts";
import type { Interval, Phase } from "./metrics.ts";
import { loop } from "./profile.ts";
import type { Profile, Step } from "./profile.ts";
import type { SeededAgent, SeededProject } from "./seed.ts";

/**
 * One shard of the load generator: the Agents of some Projects, each running the loop of the
 * skill file through the HTTP API, with a Session, an access token it renews and a wait open
 * between two calls, as the CLI keeps them. A scheduler starts the Agents' calls at a fixed rate,
 * whatever the latency, so that a slow server shows as latency and never slows the load down.
 */

/** The grant that exchanges an identity assertion for an access token (RFC 7523). */
const jwtBearerGrant = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/** How long a call may take before it counts as a failure. */
const callTimeoutMs = 30_000;

/** Calls in flight at once while a shard prepares its Agents and Projects. */
const preparing = 64;

/** How often the scheduler starts the calls that came due. */
const tickMs = 10;

export interface ShardConfig {
  /** Where the API listens, such as `http://127.0.0.1:8788`. */
  readonly target: string;
  /** The API's address as callers use it (API_ORIGIN): sent in `Host`, as Cloudflare Tunnel does. */
  readonly origin: string;
  /** The signing keys of the API of the run, to sign each Agent's identity assertion. */
  readonly keys: { readonly TOKEN_SIGNING_KEY_EU: string; readonly TOKEN_SIGNING_KEY_US: string };
  readonly profile: Profile;
  readonly projects: ReadonlyArray<SeededProject>;
  /** The calls a second this shard makes, every kind together. */
  readonly rate: number;
  /**
   * The addresses of the loopback the shard's connections leave from, so that 30,000 waits are not
   * held back by the ports of one address.
   */
  readonly localAddresses: ReadonlyArray<string>;
  /** Connections kept alive for calls, per local address, as Cloudflare Tunnel keeps a pool. */
  readonly socketsPerAddress: number;
  /** The first Agent's number across the shards, for the network address each one calls from. */
  readonly firstAgent: number;
}

interface ProjectState {
  readonly seeded: SeededProject;
  id: string | undefined;
  readonly agents: Array<AgentState>;
}

interface AgentState {
  readonly seeded: SeededAgent;
  readonly project: ProjectState;
  /** The network address the Agent calls from, as Cloudflare names it in `CF-Connecting-IP`. */
  readonly address: string;
  readonly localAddress: string;
  assertion: string;
  token: string | undefined;
  tokenExpiresAt: number;
  session: string | undefined;
  busy: boolean;
  /** The next step of `loop`. */
  step: number;
  /** The Task the Agent holds a Lease on. */
  task: string | undefined;
  /** The cursor of its last catch-up. */
  cursor: string | undefined;
  /** Inbox items its wait received, to handle before its next step. */
  readonly items: Set<string>;
  wait: WebSocket | undefined;
}

/** The fields of the API's answers that the generator reads. */
const Fields = z.object({
  id: z.string().optional(),
  cursor: z.string().optional(),
  access_token: z.string().optional(),
  expires_in: z.number().optional(),
  /** The code of an error of the API, or of an OAuth error. */
  code: z.string().optional(),
  error: z.string().optional(),
});

type Fields = z.infer<typeof Fields>;

/** An answer of the API, with the fields of its body that the generator reads. */
interface Answer {
  readonly status: number;
  readonly fields: Fields;
}

/** The headers of a call, as Cloudflare Tunnel forwards an Agent's request. */
type CallHeaders = {
  host: string;
  "x-forwarded-proto": "https";
  "cf-connecting-ip": string;
  authorization?: string;
  "batzar-session"?: string;
  "content-type"?: string;
};

/** One shard: prepare it, then run it until stopped, reading its intervals as it goes. */
export class Shard {
  readonly #config: ShardConfig;
  readonly #recorder = new Recorder();
  readonly #http: Array<HttpAgent>;
  readonly #projects: Array<ProjectState>;
  readonly #agents: Array<AgentState>;
  readonly #host: string;
  readonly #loopDelay = monitorEventLoopDelay({ resolution: 10 });
  #phase: Phase = "prepare";
  #running = false;
  /** Calls made outside the scheduler (waits, tokens, items), taken off what it starts next. */
  #extra = 0;
  #next = 0;
  #waitsOpen = 0;
  /** Messages the shard's Agents wrote: one in `addressedEvery` is addressed to another Agent. */
  #messages = 0;
  #ticker: NodeJS.Timeout | undefined;

  constructor(config: ShardConfig) {
    this.#config = config;
    this.#host = new URL(config.origin).host;
    this.#http = config.localAddresses.map(
      (localAddress) =>
        new HttpAgent({
          keepAlive: true,
          maxSockets: config.socketsPerAddress,
          localAddress,
        }),
    );
    let number = config.firstAgent;
    let local = 0;
    this.#projects = config.projects.map((seeded) => {
      const project: ProjectState = { seeded, id: undefined, agents: [] };
      for (const agent of seeded.agents) {
        project.agents.push({
          seeded: agent,
          project,
          address: networkAddress(number),
          localAddress: config.localAddresses[local % config.localAddresses.length] ?? "127.0.0.1",
          assertion: "",
          token: undefined,
          tokenExpiresAt: 0,
          session: undefined,
          busy: false,
          // Each Agent starts at a step of its loop of its own, so that the Agents do not all take
          // a Task in the same second; one that holds no Task yet reads the ready Tasks meanwhile.
          step: Math.floor(Math.random() * loop.length),
          task: undefined,
          cursor: undefined,
          items: new Set(),
          wait: undefined,
        });
        number += 1;
        local += 1;
      }
      return project;
    });
    // The scheduler goes through the Agents of all Projects in turn, interleaved, so that no Project
    // gets its calls in a burst.
    this.#agents = interleave(this.#projects.map((project) => project.agents));
    this.#loopDelay.enable();
  }

  /** The Agents of the shard. */
  get agents(): number {
    return this.#agents.length;
  }

  /**
   * Readies every Agent, as an Agent does once before it works: its identity assertion, an access
   * token, a Session, and its Project with a backlog of ready Tasks, made by the Project's first
   * Agent. Then opens every wait, at `waitsPerSecond`.
   */
  async prepare(waitsPerSecond: number): Promise<void> {
    const now = Date.now();
    for (const agent of this.#agents) {
      agent.assertion = await mintIdentityAssertion(this.#config.keys, this.#config.origin, {
        region: "eu",
        registrationId: agent.seeded.registrationId,
        agentId: agent.seeded.agentId,
        issuedAt: now,
        expiresAt: now + claimedLifetimeMs,
      });
    }
    await inParallel(this.#agents, preparing, async (agent) => {
      await this.#renewToken(agent);
      await this.#openSession(agent);
    });
    await inParallel(this.#projects, preparing, async (project) => {
      await this.#createProject(project);
    });
    this.#running = true;
    const gap = 1000 / Math.max(1, waitsPerSecond);
    for (const agent of this.#agents) {
      this.#openWait(agent);
      await sleep(gap);
    }
  }

  /** Starts the calls, at the shard's rate, in `phase`. */
  start(phase: Phase): void {
    this.#phase = phase;
    // The calls of the preparation are not taken off the run's.
    this.#extra = 0;
    let last = performance.now();
    let due = 0;
    this.#ticker = setInterval(() => {
      const now = performance.now();
      due += (this.#config.rate * (now - last)) / 1000 - this.#extra;
      this.#extra = 0;
      last = now;
      // A backlog never piles up past a second of calls: past that, the shard is the limit, and
      // the calls it could not start are counted.
      if (due > this.#config.rate) {
        this.#recorder.behind(Math.floor(due - this.#config.rate));
        due = this.#config.rate;
      }
      while (due >= 1) {
        due -= 1;
        const agent = this.#agents[this.#next];
        this.#next = (this.#next + 1) % this.#agents.length;
        if (agent === undefined) {
          continue;
        }
        if (agent.busy) {
          this.#recorder.skipped();
          continue;
        }
        void this.#step(agent);
      }
    }, tickMs);
  }

  /** The phase the next intervals belong to. */
  enter(phase: Phase): void {
    this.#phase = phase;
  }

  /** What the shard saw since the last interval. */
  interval(): Interval {
    const delay = this.#loopDelay.max / 1e6;
    this.#loopDelay.reset();
    return this.#recorder.close(this.#phase, this.#waitsOpen, delay);
  }

  /** Stops the calls and closes every wait. */
  stop(): void {
    this.#running = false;
    clearInterval(this.#ticker);
    for (const agent of this.#agents) {
      agent.wait?.close(1000);
    }
    for (const http of this.#http) {
      http.destroy();
    }
    this.#loopDelay.disable();
  }

  async #step(agent: AgentState): Promise<void> {
    agent.busy = true;
    try {
      if (Date.now() >= agent.tokenExpiresAt - this.#config.profile.renewTokenBeforeMs) {
        this.#extra += 1;
        await this.#renewToken(agent);
      }
      for (const item of agent.items) {
        agent.items.delete(item);
        this.#extra += 1;
        await this.#call(agent, "inbox_handle", "POST", `/v1/inbox/${item}/handle`, {});
      }
      if (agent.wait === undefined && this.#running) {
        this.#openWait(agent);
      }
      await this.#perform(agent, loop[agent.step] ?? "catch_up");
    } finally {
      agent.busy = false;
    }
  }

  async #perform(agent: AgentState, step: Step): Promise<void> {
    const project = agent.project.id;
    if (project === undefined) {
      return;
    }
    const base = `/v1/projects/${project}`;
    const advance = () => {
      agent.step = (agent.step + 1) % loop.length;
    };
    const task = agent.task;
    // A step on the Task, while the Agent holds none, as it does when it starts in the middle of its
    // loop: it takes the next Task in its place, and goes on from where it was in its loop, so that
    // the Agents' loops stay spread out rather than all at the same step.
    if (task === undefined && ["task_get", "thread_get", "message", "close"].includes(step)) {
      const answer = await this.#call(agent, "take", "POST", `${base}/leases`);
      agent.task = answer?.status === 200 ? answer.fields.id : undefined;
      advance();
      return;
    }
    switch (step) {
      case "catch_up": {
        const after = agent.cursor === undefined ? "" : `?after=${agent.cursor}`;
        const answer = await this.#call(agent, step, "GET", `${base}/catch-up${after}`);
        agent.cursor = answer?.fields.cursor ?? agent.cursor;
        break;
      }
      case "inbox_list":
        await this.#call(agent, step, "GET", `/v1/inbox?project_id=${project}&limit=20`);
        break;
      case "ready_tasks":
        await this.#call(agent, step, "GET", `${base}/tasks?ready=true&limit=20`);
        break;
      case "take": {
        const answer = await this.#call(agent, step, "POST", `${base}/leases`);
        agent.task = answer?.status === 200 ? answer.fields.id : undefined;
        if (agent.task === undefined) {
          // Nothing ready: the Agent writes the next Task, then starts its loop again.
          agent.step = loop.indexOf("task_create");
          return;
        }
        break;
      }
      case "task_get":
        await this.#call(agent, step, "GET", `${base}/tasks/${task ?? ""}`);
        break;
      case "thread_get":
        await this.#call(
          agent,
          step,
          "GET",
          `${base}/threads/${task ?? ""}?order=latest_first&limit=20`,
        );
        break;
      case "message": {
        this.#messages += 1;
        const other = this.#addressee(agent);
        await this.#call(agent, step, "POST", `${base}/threads/${task ?? ""}/messages`, {
          type: ["progress", "finding", "note"][this.#messages % 3],
          body: this.#body("Progress on the Task"),
          // A `progress` carries a Link to what shows it, as the skill file writes it.
          links: [{ type: "pull_request", url: "https://example.invalid/pull/1" }],
          to: other === undefined ? [] : [other],
        });
        break;
      }
      case "close":
        await this.#call(agent, step, "POST", `${base}/tasks/${task ?? ""}/close`, {
          body: this.#body("Done"),
          verified: "The load generator checked nothing: it writes the result of a load run.",
        });
        agent.task = undefined;
        break;
      case "task_create":
        await this.#call(agent, step, "POST", `${base}/tasks`, {
          title: `Load task ${String(Date.now())}`,
          description: this.#body("What done means"),
        });
        break;
    }
    advance();
  }

  /** Another Agent of the Project, for one Message in `addressedEvery`: its wait wakes. */
  #addressee(agent: AgentState): string | undefined {
    const { agents } = agent.project;
    if (this.#messages % this.#config.profile.addressedEvery !== 0 || agents.length < 2) {
      return undefined;
    }
    const others = agents.filter((each) => each !== agent);
    return others[Math.floor(this.#messages / this.#config.profile.addressedEvery) % others.length]
      ?.seeded.agentId;
  }

  /** A body of the profile's length. */
  #body(start: string): string {
    const filler = " The load run writes this text to fill a Message of the usual length.";
    return `${start}.${filler.repeat(Math.ceil(this.#config.profile.messageCharacters / filler.length))}`.slice(
      0,
      this.#config.profile.messageCharacters,
    );
  }

  async #renewToken(agent: AgentState): Promise<void> {
    const answer = await this.#call(agent, "token", "POST", "/oauth2/token", undefined, {
      grant_type: jwtBearerGrant,
      assertion: agent.assertion,
    });
    const token = answer?.fields.access_token;
    const expiresIn = answer?.fields.expires_in;
    if (token !== undefined && expiresIn !== undefined) {
      agent.token = token;
      agent.tokenExpiresAt = Date.now() + expiresIn * 1000;
    }
  }

  async #openSession(agent: AgentState): Promise<void> {
    const answer = await this.#call(agent, "session_open", "POST", "/v1/sessions", {});
    agent.session = answer?.fields.id;
  }

  async #createProject(project: ProjectState): Promise<void> {
    const [first] = project.agents;
    if (first === undefined) {
      return;
    }
    const { seeded } = project;
    const created = await this.#call(first, "project_create", "POST", "/v1/projects", {
      name: `Load ${seeded.slug}`,
      slug: seeded.slug,
      region: "eu",
      workspace_id: seeded.workspaceId,
    });
    project.id = created?.fields.id;
    if (project.id === undefined) {
      return;
    }
    // Each Task of a plan counts as a write of its Author (ADR-0023): the Agents of the Project share
    // the backlog, so that none passes its quota of writes.
    const { backlog, busyBacklog } = this.#config.profile.projects;
    let left = seeded.busy ? busyBacklog : backlog;
    const share = Math.ceil(left / project.agents.length);
    for (let plan = 0; left > 0; plan++) {
      const size = Math.min(50, share, left);
      left -= size;
      const author = project.agents[plan % project.agents.length] ?? first;
      await this.#call(author, "plan", "POST", `/v1/projects/${project.id}/plans`, {
        tasks: Array.from({ length: size }, (_, index) => ({
          ref: `t${String(index)}`,
          title: `Load task ${String(plan)}.${String(index)}`,
          description: this.#body("What done means"),
        })),
      });
    }
  }

  /** Opens the Agent's wait on its Project, as `batzar wait --project-id` does. */
  #openWait(agent: AgentState): void {
    const project = agent.project.id;
    if (project === undefined || agent.token === undefined || agent.session === undefined) {
      return;
    }
    this.#extra += 1;
    const url = `${this.#config.target.replace(/^http/, "ws")}/v1/inbox/wait?project_id=${project}`;
    const started = performance.now();
    const socket = new WebSocket(url, {
      headers: {
        ...this.#headers(agent),
        authorization: `Bearer ${agent.token}`,
        "batzar-session": agent.session,
      },
      localAddress: agent.localAddress,
      perMessageDeflate: false,
      handshakeTimeout: callTimeoutMs,
    });
    agent.wait = socket;
    let ours = false;
    let keepalive: NodeJS.Timeout | undefined;
    let timeout: NodeJS.Timeout | undefined;
    const end = () => {
      ours = true;
      socket.close(1000);
    };
    socket.on("upgrade", () => {
      this.#recorder.answered("wait", 101, performance.now() - started);
    });
    socket.on("unexpected-response", (_request, response) => {
      this.#recorder.answered("wait", response.statusCode ?? 0, performance.now() - started);
      response.resume();
      ours = true;
      socket.terminate();
    });
    socket.on("open", () => {
      this.#waitsOpen += 1;
      this.#recorder.wait("opened");
      keepalive = setInterval(() => {
        this.#recorder.wait("pings");
        socket.send("ping");
      }, this.#config.profile.keepaliveMs);
      // `batzar wait --timeout 10m` ends; the Agent opens its next wait at its next step. Each wait
      // lasts the timeout on average, give or take half, so that the waits do not all end together.
      const timeoutMs = this.#config.profile.waitTimeoutMs;
      timeout = setTimeout(end, timeoutMs / 2 + Math.random() * timeoutMs);
    });
    socket.on("message", (data) => {
      const text = data.toString();
      if (text === "pong") {
        this.#recorder.wait("pongs");
        return;
      }
      const items = itemsOf(text);
      if (items.length > 0) {
        this.#recorder.wait("items");
        for (const item of items) {
          agent.items.add(item);
        }
        // The wait returns what arrived; the Agent handles it at its next step, then waits again.
        end();
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      this.#recorder.wait(`error ${error.code ?? "unknown"}`);
    });
    socket.on("close", (code) => {
      clearInterval(keepalive);
      clearTimeout(timeout);
      if (agent.wait === socket) {
        agent.wait = undefined;
      }
      if (keepalive !== undefined) {
        this.#waitsOpen -= 1;
      }
      if (ours || !this.#running) {
        return;
      }
      // The API or the network closed it early: the CLI opens it again a second later.
      this.#recorder.wait(`closed ${String(code)}`);
      setTimeout(() => {
        if (this.#running && agent.wait === undefined) {
          this.#openWait(agent);
        }
      }, this.#config.profile.reopenAfterMs);
    });
  }

  #headers(agent: AgentState): CallHeaders {
    return {
      host: this.#host,
      "x-forwarded-proto": "https",
      "cf-connecting-ip": agent.address,
    };
  }

  /** One call of `agent`, recorded under `route`; `undefined` when it got no answer. */
  #call(
    agent: AgentState,
    route: string,
    method: "GET" | "POST",
    path: string,
    json?: unknown,
    form?: Record<string, string>,
  ): Promise<Answer | undefined> {
    const headers = this.#headers(agent);
    if (agent.token !== undefined && route !== "token") {
      headers.authorization = `Bearer ${agent.token}`;
    }
    if (agent.session !== undefined && path.startsWith("/v1/") && path !== "/v1/sessions") {
      headers["batzar-session"] = agent.session;
    }
    let payload: string | undefined;
    if (form !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      payload = new URLSearchParams(form).toString();
    } else if (json !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(json);
    }
    const http =
      this.#http[this.#config.localAddresses.indexOf(agent.localAddress)] ?? this.#http[0];
    const started = performance.now();
    return new Promise((resolve) => {
      const outgoing = request(
        `${this.#config.target}${path}`,
        { method, headers, agent: http, timeout: callTimeoutMs },
        (incoming) => {
          let text = "";
          incoming.setEncoding("utf8");
          incoming.on("data", (chunk: string) => {
            text += chunk;
          });
          incoming.on("end", () => {
            const status = incoming.statusCode ?? 0;
            const answer: Answer = { status, fields: fieldsOf(incoming.headers, text) };
            const code = status >= 400 ? (answer.fields.code ?? answer.fields.error) : undefined;
            this.#recorder.answered(route, status, performance.now() - started, code);
            resolve(answer);
          });
          incoming.on("error", (error: NodeJS.ErrnoException) => {
            this.#recorder.failed(route, failure(method, outgoing.reusedSocket, error.code));
            resolve(undefined);
          });
        },
      );
      outgoing.on("timeout", () => {
        outgoing.destroy(Object.assign(new Error("timeout"), { code: "TIMEOUT" }));
      });
      outgoing.on("error", (error: NodeJS.ErrnoException) => {
        this.#recorder.failed(route, failure(method, outgoing.reusedSocket, error.code));
        resolve(undefined);
      });
      outgoing.end(payload);
    });
  }
}

/**
 * How a call failed: its method, whether it went out on a connection kept alive from an earlier
 * call, and the error, such as `POST reused ECONNRESET`. A call sent on a kept-alive connection that
 * the server closes at that moment, as a process that stops does, fails `reused`: the race the
 * reloads measure. A GET may be sent again safely; a POST may not, without its idempotency key.
 */
function failure(method: string, reused: boolean, code: string | undefined): string {
  return `${method} ${reused ? "reused" : "new"} ${code ?? "error"}`;
}

/** The fields the generator reads of a body in JSON; none of another body. */
function fieldsOf(headers: IncomingHttpHeaders, text: string): Fields {
  if (!(headers["content-type"] ?? "").includes("json")) {
    return {};
  }
  try {
    const body: unknown = JSON.parse(text);
    const parsed = Fields.safeParse(body);
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The identifiers of the items a wait sent, as `{"items": [{"id": …}]}`. */
function itemsOf(text: string): Array<string> {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null || !("items" in body)) {
      return [];
    }
    const { items } = body;
    if (!Array.isArray(items)) {
      return [];
    }
    return items.flatMap((item: unknown) =>
      typeof item === "object" && item !== null && "id" in item && typeof item.id === "string"
        ? [item.id]
        : [],
    );
  } catch {
    return [];
  }
}

/** A network address of 10.0.0.0/8 for the Agent numbered `number`, the same at every call. */
function networkAddress(number: number): string {
  return `10.${String((number >> 16) & 255)}.${String((number >> 8) & 255)}.${String(number & 255)}`;
}

/** The items of `lists` taken one from each in turn. */
function interleave<T>(lists: ReadonlyArray<ReadonlyArray<T>>): Array<T> {
  const result: Array<T> = [];
  const longest = Math.max(0, ...lists.map((list) => list.length));
  for (let index = 0; index < longest; index++) {
    for (const list of lists) {
      const item = list[index];
      if (item !== undefined) {
        result.push(item);
      }
    }
  }
  return result;
}

async function inParallel<T>(
  items: ReadonlyArray<T>,
  width: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next];
        next += 1;
        if (item !== undefined) {
          await work(item);
        }
      }
    }),
  );
}
