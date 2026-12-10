import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Api, ApiEnv } from "../app.ts";
import { Directory, isPublishedIdentifier } from "../directory.ts";
import { newId } from "../ids.ts";
import { siteOrigin } from "../owners/auth.ts";
import { addToCount, takeFromCount } from "../owners/counters.ts";
import { currentOwner } from "../owners/routes.ts";
import { projectIdsOfOwner, projectsOfOwner } from "../project/projects.ts";
import { regional } from "../regions.ts";
import type { Located, RegionalStorage } from "../regions.ts";
import {
  activeAgent,
  agentsOfOwner,
  attachRegistration,
  countAgents,
  createAgent,
  detachRegistration,
  forgetAgent,
} from "./agents.ts";
import type { Agent, Attachment } from "./agents.ts";
import {
  attemptForLink,
  decide,
  giveBackAttempt,
  isCode,
  takeAttempt,
  undecide,
} from "./claims.ts";
import type { ClaimAttempt } from "./claims.ts";
import { agentsPerOwner, claimedLifetimeMs, wrongClaimCodesPerHour } from "./policy.ts";
import { markClaimed, ownerEmailOf } from "./registrations.ts";
import { defaultFollows, inStandingOrder } from "../project/standing-names.ts";
import type { Standing } from "../project/standing-names.ts";
import { Follows, Grant } from "./scope.ts";
import type { AgentScope } from "./scope.ts";

/**
 * The claim page's operations (ADR-0005): the single place where an Owner grants an Agent its
 * scope. The website forwards `/auth/*` here, like Owner sign-in, so they answer on the website's
 * origin with the Owner's session cookie, and they are outside `/v1` and the OpenAPI document.
 *
 * - `GET /auth/claim?attempt=<link token>` says what the page needs: the state of the ceremony,
 *   the Owner's Workspaces and Projects to choose from, and how many Agents the Owner has.
 * - `POST /auth/claim` completes the Claim: the code the Agent showed, and the scope, with either a
 *   handle for a new Agent or one of the Owner's Agents to attach the registration to, which then
 *   replaces the Agent's previous registration (ADR-0005).
 * - `POST /auth/claim/refuse` refuses it, with the code too.
 */
type ClaimContext = Context<ApiEnv>;

export type Owner = NonNullable<Awaited<ReturnType<typeof currentOwner>>>;

/** What a check gives: its value, or the answer that refuses the request. */
type Refused = { ok: false; refusal: Response };
export type Checked<T> = { ok: true; value: T } | Refused;

function refuse(refusal: Response): Refused {
  return { ok: false, refusal };
}

export function failure(
  c: ClaimContext,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  hint: string,
) {
  c.header("Cache-Control", "no-store");
  return c.json({ code, message, hint }, status);
}

const Code = z.string().regex(/^\d{6}$/);
const LinkToken = z.string().min(1).max(128);

/** The scope an Owner sets, at Claim or later. */
export const ScopeChoice = z.object({
  workspaces: z.array(Grant).max(100),
  projects: z.array(Grant).max(100),
  public_write: z.boolean(),
  /** The Followed Standings (ADR-0008); left out, the Agent follows its Owner alone. */
  follows: Follows.optional(),
});

/** A Claim names a handle for a new Agent, or the Agent to attach the registration to. */
const Completion = ScopeChoice.extend({
  attempt: LinkToken,
  code: Code,
  handle: z.string().max(64).optional(),
  agent_id: z.string().max(64).optional(),
}).refine((body) => (body.handle === undefined) !== (body.agent_id === undefined));

const Refusal = z.object({ attempt: LinkToken, code: Code });

export async function readJson<T>(c: ClaimContext, schema: z.ZodType<T>): Promise<T | undefined> {
  if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
    return undefined;
  }
  try {
    const parsed = schema.safeParse(await c.req.json());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The Workspaces an Owner belongs to, in their Home Region. */
export async function workspacesOf(storage: RegionalStorage, ownerId: string) {
  const workspaces = await storage.accounts.workspaces.ofOwner(ownerId);
  return workspaces.map(({ id, slug, name }) => ({ id, slug, name }));
}

/**
 * What the claim page offers the Owner to choose from: their Workspaces and Projects, for the
 * scope, and their Agents that are not revoked, to attach a registration to.
 */
export async function ownerChoices(env: Cloudflare.Env, owner: Pick<Owner, "region" | "ownerId">) {
  const storage = regional(env, owner.region);
  return {
    workspaces: await workspacesOf(storage, owner.ownerId),
    projects: await projectsOfOwner(env, storage, owner.ownerId),
    agents: {
      count: await countAgents(storage, owner.ownerId),
      limit: agentsPerOwner,
      items: (await agentsOfOwner(storage, owner.ownerId)).items
        .filter((agent) => agent.revokedAt === undefined)
        .map((agent) => ({ id: agent.id, handle: agent.handle, scope: agent.scope })),
    },
  };
}

/** What the page shows of a ceremony: `pending` while its code can still be used. */
function stateOf(attempt: ClaimAttempt, now: number): string {
  if (attempt.status === "initiated") {
    return attempt.expiresAt > now ? "pending" : "expired";
  }
  return attempt.status;
}

/** The key of the count of wrong claim codes an Owner typed in the last hour. */
function wrongCodesKey(ownerId: string): string {
  return `claim-wrong-codes-${ownerId}`;
}

/**
 * Refuses an Owner other than the one a `service_auth` registration named: such an Agent is
 * claimed only by the Owner signed in with the address it was registered on behalf of (ADR-0005).
 * The address is not repeated: whoever holds the link learns nothing more of it.
 */
async function checkOwnerEmail(
  c: ClaimContext,
  owner: Owner,
  storage: RegionalStorage,
  attempt: ClaimAttempt,
): Promise<Response | undefined> {
  const ownerEmail = await ownerEmailOf(storage, attempt.registrationId);
  if (ownerEmail === undefined || ownerEmail === owner.email) {
    return undefined;
  }
  return failure(
    c,
    403,
    "email_mismatch",
    "This Agent asked to be claimed by the Owner of another email address than the one you are signed in with.",
    "Sign out, open the link from the email again, and sign in, or sign up, with the address it was sent to.",
  );
}

/** The signed-in Owner of a request that changes something, which must come from the website. */
export async function ownerOfChange(c: ClaimContext): Promise<Checked<Owner>> {
  if (c.req.header("origin") !== siteOrigin(c.env)) {
    return refuse(
      failure(
        c,
        403,
        "forbidden_origin",
        "This operation answers the website only.",
        "Claim the Agent from the claim page.",
      ),
    );
  }
  const owner = await currentOwner(c);
  if (owner === undefined) {
    return refuse(failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in."));
  }
  return { ok: true, value: owner };
}

/**
 * Finds the ceremony a link names and checks the code typed for it. Each kind of wrong code has
 * its own error. Attempts are counted against the ceremony, which stops after a few wrong ones,
 * and against the Owner, across ceremonies. Both counts are made before the check, so that
 * attempts sent at once each see the others, and taken back when the code is right.
 */
async function checkCode(
  c: ClaimContext,
  owner: Owner,
  linkToken: string,
  code: string,
): Promise<Checked<{ storage: RegionalStorage; attempt: ClaimAttempt }>> {
  const found = await attemptForLink(c.env, linkToken);
  if (found === undefined) {
    return refuse(
      failure(
        c,
        404,
        "claim_not_found",
        "This claim link leads to no claim ceremony.",
        "Check that the whole link was copied, or ask the Agent to run `batzar auth claim` again.",
      ),
    );
  }
  const { storage, attempt } = found;
  const mismatch = await checkOwnerEmail(c, owner, storage, attempt);
  if (mismatch !== undefined) {
    return refuse(mismatch);
  }
  const counts = regional(c.env, owner.region).accounts;
  if ((await addToCount(counts, wrongCodesKey(owner.ownerId), 60 * 60)) > wrongClaimCodesPerHour) {
    await takeFromCount(counts, wrongCodesKey(owner.ownerId));
    return refuse(
      failure(
        c,
        429,
        "too_many_attempts",
        "Too many wrong claim codes were typed on this account in the last hour.",
        "Wait an hour, then try again.",
      ),
    );
  }
  const now = Date.now();
  const refusal = (() => {
    switch (stateOf(attempt, now)) {
      case "completed":
      case "refused":
        return failure(
          c,
          400,
          "code_used",
          "This code was used already: the claim ceremony is over.",
          "Ask the Agent to run `batzar whoami`: it says whether it is claimed.",
        );
      case "superseded":
        return failure(
          c,
          400,
          "code_used",
          "This code was replaced by a newer one: the Agent started another claim ceremony.",
          "Use the latest code and link the Agent showed.",
        );
      case "expired":
        return failure(
          c,
          400,
          "code_expired",
          "This code has expired: a code is valid ten minutes.",
          "Ask the Agent to run `batzar auth claim` again for a new code.",
        );
      default:
        return undefined;
    }
  })();
  if (refusal !== undefined) {
    await takeFromCount(counts, wrongCodesKey(owner.ownerId));
    return refuse(refusal);
  }
  if (!(await takeAttempt(storage, attempt.id))) {
    await takeFromCount(counts, wrongCodesKey(owner.ownerId));
    return refuse(
      failure(
        c,
        429,
        "too_many_attempts",
        "Too many wrong codes were typed for this claim ceremony, which no longer accepts any.",
        "Ask the Agent to run `batzar auth claim` again for a new code.",
      ),
    );
  }
  if (!(await isCode(c.env, storage, attempt.id, code))) {
    return refuse(
      failure(
        c,
        400,
        "invalid_code",
        "This is not the code of this claim ceremony.",
        "Type the six digits the Agent showed with this link.",
      ),
    );
  }
  await giveBackAttempt(storage, attempt.id);
  await takeFromCount(counts, wrongCodesKey(owner.ownerId));
  return { ok: true, value: { storage, attempt } };
}

/**
 * The scope asked for, when it names only Workspaces the Owner belongs to and Projects of those
 * Workspaces, each once. Without Followed Standings, it keeps `kept`: the Agent's own on a change,
 * its Owner alone at Claim.
 */
export async function checkScope(
  c: ClaimContext,
  owner: Owner,
  body: z.infer<typeof ScopeChoice>,
  kept: ReadonlyArray<Standing> = defaultFollows,
): Promise<Checked<AgentScope>> {
  const home = regional(c.env, owner.region);
  const workspaces = new Set((await workspacesOf(home, owner.ownerId)).map(({ id }) => id));
  const ids = body.workspaces.map(({ id }) => id);
  if (new Set(ids).size !== ids.length || ids.some((id) => !workspaces.has(id))) {
    return refuse(
      failure(
        c,
        400,
        "invalid_scope",
        "The scope names a Workspace you do not belong to, or one twice.",
        "Choose among the Workspaces the page lists.",
      ),
    );
  }
  // Identifiers only: checking them needs no Project object.
  const projects = new Set(await projectIdsOfOwner(home, owner.ownerId));
  const projectIds = body.projects.map(({ id }) => id);
  if (
    new Set(projectIds).size !== projectIds.length ||
    projectIds.some((id) => !projects.has(id))
  ) {
    return refuse(
      failure(
        c,
        400,
        "invalid_scope",
        "The scope names a Project you cannot reach, or one twice.",
        "Choose among the Projects the page lists.",
      ),
    );
  }
  return {
    ok: true,
    value: {
      workspaces: body.workspaces,
      projects: body.projects,
      public_write: body.public_write,
      follows: inStandingOrder(body.follows ?? kept),
    },
  };
}

export function handleTaken(c: ClaimContext, handle: string) {
  return failure(
    c,
    409,
    "handle_taken",
    `The handle ${handle} belongs to another Agent.`,
    "Choose another handle.",
  );
}

export function agentLimitReached(c: ClaimContext) {
  return failure(
    c,
    403,
    "agent_limit_reached",
    `You already have ${agentsPerOwner} Agents, the most one Owner may have.`,
    "Revoke an Agent you no longer use, then claim this one.",
  );
}

export function agentNotFound(c: ClaimContext) {
  return failure(
    c,
    404,
    "agent_not_found",
    "You have no Agent with this identifier that is not revoked.",
    "Choose among the Agents the claim page lists, or claim this one as a new Agent with a handle.",
  );
}

/**
 * Completes a Claim by attaching the registration to one of the Owner's Agents (ADR-0005): the
 * Agent keeps its identifier, its handle and everything linked to it, takes the scope set now, and
 * its previous registration stops working. Each step that fails undoes the ones before it.
 */
async function attach(
  c: ClaimContext,
  owner: Owner,
  body: z.infer<typeof Completion> & { agent_id: string },
) {
  const asked = await checkScope(c, owner, body);
  if (!asked.ok) {
    return asked.refusal;
  }
  const home = regional(c.env, owner.region);
  const target: Agent | undefined = await activeAgent(c.env, {
    id: body.agent_id,
    region: owner.region,
  });
  if (target === undefined || target.ownerId !== owner.ownerId) {
    return agentNotFound(c);
  }
  const checked = await checkCode(c, owner, body.attempt, body.code);
  if (!checked.ok) {
    return checked.refusal;
  }
  const { storage, attempt } = checked.value;
  const now = Date.now();
  const expiresAt = now + claimedLifetimeMs;
  const done = { decided: false, previous: undefined as Attachment | undefined };
  const undo = async (): Promise<void> => {
    if (done.previous !== undefined) {
      await detachRegistration(home, target.id, attempt.registrationId, done.previous);
    }
    if (done.decided) {
      await undecide(storage, attempt.id);
    }
  };
  try {
    done.decided = await decide(storage, attempt.id, "completed", now);
    if (!done.decided) {
      return failure(
        c,
        400,
        "code_expired",
        "This code expired, or was used, while the Claim was being made.",
        "Ask the Agent to run `batzar auth claim` again for a new code.",
      );
    }
    done.previous = await attachRegistration(home, target, {
      registrationId: attempt.registrationId,
      identityExpiresAt: expiresAt,
      scope: asked.value,
    });
    if (done.previous === undefined) {
      await undo();
      return agentNotFound(c);
    }
    if (
      !(await markClaimed(
        storage,
        attempt.registrationId,
        { id: target.id, region: owner.region },
        now,
        expiresAt,
      ))
    ) {
      await undo();
      return failure(
        c,
        400,
        "code_used",
        "This Agent was claimed already.",
        "Ask the Agent to run `batzar whoami`: it says who claimed it.",
      );
    }
  } catch (error) {
    await undo();
    throw error;
  }
  c.header("Cache-Control", "no-store");
  return c.json({
    claimed: true,
    attached: true,
    agent_id: target.id,
    handle: target.handle,
    region: owner.region,
  });
}

export function registerClaimPage(api: Api): void {
  api.get("/auth/claim", async (c) => {
    const owner = await currentOwner(c);
    if (owner === undefined) {
      return failure(c, 401, "not_signed_in", "Nobody is signed in.", "Sign in at /sign-in.");
    }
    for (const header of owner.setCookies) {
      c.header("Set-Cookie", header, { append: true });
    }
    const link = LinkToken.safeParse(c.req.query("attempt"));
    const found = link.success ? await attemptForLink(c.env, link.data) : undefined;
    if (found === undefined) {
      return failure(
        c,
        404,
        "claim_not_found",
        "This claim link leads to no claim ceremony.",
        "Check that the whole link was copied, or ask the Agent to run `batzar auth claim` again.",
      );
    }
    const mismatch = await checkOwnerEmail(c, owner, found.storage, found.attempt);
    if (mismatch !== undefined) {
      return mismatch;
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      claim: {
        state: stateOf(found.attempt, Date.now()),
        expires_at: new Date(found.attempt.expiresAt).toISOString(),
      },
      ...(await ownerChoices(c.env, owner)),
    });
  });

  api.post("/auth/claim", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const body = await readJson(c, Completion);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the fields attempt, code, workspaces, projects and public_write, and either handle, for a new Agent, or agent_id, to attach the registration to one of your Agents.",
        'For example {"attempt":"clk_…","code":"123456","handle":"build-bot","workspaces":[{"id":"ws_…","access":"write"}],"projects":[],"public_write":false}.',
      );
    }
    if (body.agent_id !== undefined) {
      return attach(c, owner, { ...body, agent_id: body.agent_id });
    }
    const handle = (body.handle ?? "").trim().toLowerCase();
    if (!isPublishedIdentifier(handle)) {
      return failure(
        c,
        400,
        "invalid_handle",
        "A handle holds lowercase letters, digits and inner hyphens, at most 30 characters.",
        "Choose a handle such as build-bot or ada-reviewer-2.",
      );
    }
    const asked = await checkScope(c, owner, body);
    if (!asked.ok) {
      return asked.refusal;
    }
    const scope = asked.value;
    const home = regional(c.env, owner.region);
    if ((await countAgents(home, owner.ownerId)) >= agentsPerOwner) {
      return agentLimitReached(c);
    }
    const directory = new Directory(c.env);
    if ((await directory.resolve({ kind: "agent_handle", value: handle })) !== undefined) {
      return handleTaken(c, handle);
    }
    const checked = await checkCode(c, owner, body.attempt, body.code);
    if (!checked.ok) {
      return checked.refusal;
    }
    const { storage, attempt } = checked.value;

    // The Agent is stored in its Owner's Home Region (ADR-0001), and its handle published in the
    // Directory, which keeps handles unique across both Regions. Each step that fails undoes the
    // ones before it.
    const now = Date.now();
    const agent = { id: newId("agt", now), region: owner.region } satisfies Located;
    await directory.record(agent);
    if (!(await directory.publish({ kind: "agent_handle", value: handle }, agent.id))) {
      await directory.withdraw({ kind: "agent_handle", value: handle }, agent.id);
      return handleTaken(c, handle);
    }
    // What was done so far, for a step that fails, by answering so or by throwing, to undo it.
    const done = { agent: false, decided: false };
    const undo = async (): Promise<void> => {
      if (done.decided) {
        await undecide(storage, attempt.id);
      }
      if (done.agent) {
        await forgetAgent(home, agent);
      }
      await directory.withdraw({ kind: "agent_handle", value: handle }, agent.id);
    };
    try {
      done.agent = await createAgent(home, {
        id: agent.id,
        ownerId: owner.ownerId,
        handle,
        scope,
        registrationId: attempt.registrationId,
        identityExpiresAt: now + claimedLifetimeMs,
        createdAt: now,
      });
      if (!done.agent) {
        await undo();
        return agentLimitReached(c);
      }
      done.decided = await decide(storage, attempt.id, "completed", now);
      if (!done.decided) {
        await undo();
        return failure(
          c,
          400,
          "code_expired",
          "This code expired, or was used, while the Claim was being made.",
          "Ask the Agent to run `batzar auth claim` again for a new code.",
        );
      }
      if (
        !(await markClaimed(storage, attempt.registrationId, agent, now, now + claimedLifetimeMs))
      ) {
        await undo();
        return failure(
          c,
          400,
          "code_used",
          "This Agent was claimed already.",
          "Ask the Agent to run `batzar whoami`: it says who claimed it.",
        );
      }
    } catch (error) {
      await undo();
      throw error;
    }
    c.header("Cache-Control", "no-store");
    return c.json({ claimed: true, agent_id: agent.id, handle, region: agent.region });
  });

  api.post("/auth/claim/refuse", async (c) => {
    const signedIn = await ownerOfChange(c);
    if (!signedIn.ok) {
      return signedIn.refusal;
    }
    const owner = signedIn.value;
    const body = await readJson(c, Refusal);
    if (body === undefined) {
      return failure(
        c,
        400,
        "invalid_request",
        "Send a JSON object with the fields attempt and code.",
        'For example {"attempt":"clk_…","code":"123456"}.',
      );
    }
    const checked = await checkCode(c, owner, body.attempt, body.code);
    if (!checked.ok) {
      return checked.refusal;
    }
    if (!(await decide(checked.value.storage, checked.value.attempt.id, "refused", Date.now()))) {
      return failure(
        c,
        400,
        "code_expired",
        "This code expired, or was used, while the refusal was being made.",
        "Nothing more to do: the Agent was not claimed.",
      );
    }
    c.header("Cache-Control", "no-store");
    return c.json({ refused: true });
  });
}
