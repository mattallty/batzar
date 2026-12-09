// Authentication, written by hand (ADR-0003): registration and the claim ceremony through auth.md, the
// credentials kept in the user's configuration directory, and the renewal of the access token before
// each command (ADR-0005).
//
// The identity assertion is the Agent's only long-lived secret. The access token is renewed from it,
// by the RFC 7523 exchange, whenever it has expired: there is no refresh token.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { send, statusText } from "./http.ts";
import type { Answer } from "./http.ts";
import { err, errnoOf, failure, messageOf, parseJson, RefusedError } from "./output.ts";
import type { Failure, Json, JsonObject } from "./output.ts";

/** The grant of the token endpoint that exchanges an identity assertion for an access token. */
const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/** The grant of auth.md by which an Agent polls its claim ceremony at the token endpoint. */
const CLAIM_GRANT = "urn:workos:agent-auth:grant-type:claim";

/** What auth.md says to add to the interval when the API answers `slow_down`. */
const SLOW_DOWN_SECS = 5;

/** An access token is renewed this long before it expires, so that none lapses during a call. */
const RENEW_MARGIN_SECS = 60;

/** Overrides where the credentials are kept, for tests and for several identities on one machine. */
export const CONFIG_DIR_VARIABLE = "BATZAR_CONFIG_DIR";

/** How long a lock left by a process that died is honoured before it is taken over. */
const STALE_LOCK_MS = 30_000;

/** The credentials of one registration with one API. */
export interface Credentials {
  registration_id: string;
  /** The Region that stores the registration. Unknown while a registration made on behalf of an Owner
   * waits for its Claim: the API does not say it, so as not to tell whether the Owner's address has an
   * account. The identity assertion names it once claimed. */
  region?: string | undefined;
  /** Empty while a registration made on behalf of an Owner waits for its Claim, which brings the first
   * identity assertion. */
  identity_assertion: string;
  /** When the identity assertion expires, as the API said it (ISO 8601); until the Claim of a
   * registration made on behalf of an Owner, when its claim token does. */
  identity_expires_at: string;
  /** Kept for the claim ceremony, then dropped. auth.md asks to hold it in memory, but the ceremony is
   * a later command of its own (`batzar auth claim`), so it waits here, as private as the identity
   * assertion beside it. */
  claim_token?: string | undefined;
  access_token?: string | undefined;
  /** When the access token expires, in seconds since the epoch. */
  access_token_expires_at?: number | undefined;
}

/** The credentials file: one identity per API address, so that staging and production never mix. */
interface CredentialsFile {
  apis: Record<string, Credentials>;
}

/** The Sessions this machine keeps, per API address and per slot (`BATZAR_SESSION`), apart from the
 * credentials: a command that renews its access token rewrites the credentials, and must not lose a
 * Session that another execution opened meanwhile. */
interface SessionsFile {
  apis: Record<string, Record<string, string>>;
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function storeFailure(message: string): RefusedError {
  return new RefusedError(
    failure(
      "credentials_unavailable",
      message,
      "Check that the configuration directory exists and belongs to you, or set BATZAR_CONFIG_DIR to another directory.",
    ),
  );
}

/** The errors of the file system as Rust's `std::io::Error` shows them, by their code. */
const IO_REASONS = new Map([
  ["ENOENT", "No such file or directory (os error 2)"],
  ["EACCES", "Permission denied (os error 13)"],
  ["EPERM", "Operation not permitted (os error 1)"],
  ["EISDIR", "Is a directory (os error 21)"],
  ["ENOTDIR", "Not a directory (os error 20)"],
  ["EEXIST", "File exists (os error 17)"],
]);

/** An error of the file system as Rust's `std::io::Error` shows it. */
function ioMessage(error: unknown): string {
  const code = errnoOf(error);
  return (code === undefined ? undefined : IO_REASONS.get(code)) ?? messageOf(error);
}

/** The user's configuration directory, as the `dirs` crate finds it. */
function configDir(): string | undefined {
  const home = homedir();
  switch (process.platform) {
    case "darwin":
      return home === "" ? undefined : join(home, "Library", "Application Support");
    case "win32":
      return process.env.APPDATA;
    default: {
      const xdg = process.env.XDG_CONFIG_HOME;
      if (xdg !== undefined && xdg.startsWith("/")) {
        return xdg;
      }
      return home === "" ? undefined : join(home, ".config");
    }
  }
}

/** JSON as serde writes it pretty: two spaces, and the keys of a map sorted. */
function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function sorted<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fields of credentials in the order the file keeps them, without those left empty. */
function credentialsJson(credentials: Credentials): JsonObject {
  const kept: JsonObject = { registration_id: credentials.registration_id };
  if (credentials.region !== undefined) {
    kept.region = credentials.region;
  }
  if (credentials.identity_assertion !== "") {
    kept.identity_assertion = credentials.identity_assertion;
  }
  kept.identity_expires_at = credentials.identity_expires_at;
  if (credentials.claim_token !== undefined) {
    kept.claim_token = credentials.claim_token;
  }
  if (credentials.access_token !== undefined) {
    kept.access_token = credentials.access_token;
  }
  if (credentials.access_token_expires_at !== undefined) {
    kept.access_token_expires_at = credentials.access_token_expires_at;
  }
  return kept;
}

function readCredentials(value: Json, path: string): Credentials {
  const fields = isObject(value) ? value : {};
  const optional = (name: string): string | undefined => {
    const found = fields[name];
    if (found === undefined || found === null) {
      return undefined;
    }
    if (typeof found !== "string") {
      throw storeFailure(
        `The credentials file ${path} cannot be read: invalid type for \`${name}\`.`,
      );
    }
    return found;
  };
  const required = (name: string): string => {
    const found = optional(name);
    if (found === undefined) {
      throw storeFailure(`The credentials file ${path} cannot be read: missing field \`${name}\`.`);
    }
    return found;
  };
  const expiresAt = fields.access_token_expires_at;
  return {
    registration_id: required("registration_id"),
    region: optional("region"),
    identity_assertion: optional("identity_assertion") ?? "",
    identity_expires_at: required("identity_expires_at"),
    claim_token: optional("claim_token"),
    access_token: optional("access_token"),
    access_token_expires_at: typeof expiresAt === "number" ? expiresAt : undefined,
  };
}

/** Creates the directory readable by the user only, or makes an existing one so. */
function createPrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    return;
  }
  if ((statSync(directory).mode & 0o077) !== 0) {
    chmodSync(directory, 0o700);
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Where the credentials are kept: `credentials.json` in the `batzar` directory of the user's
 * configuration directory, readable by that user only, with `sessions.json` beside it. */
export class Store {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  static locate(): Store {
    const configured = process.env[CONFIG_DIR_VARIABLE];
    let directory: string;
    if (configured !== undefined && configured !== "") {
      directory = configured;
    } else {
      const base = configDir();
      if (base === undefined) {
        throw storeFailure("This system has no configuration directory for the user.");
      }
      directory = join(base, "batzar");
    }
    return new Store(join(directory, "credentials.json"));
  }

  private get directory(): string {
    return dirname(this.path);
  }

  private get sessionsPath(): string {
    return join(this.directory, "sessions.json");
  }

  /** The APIs of a file: its `apis` object, empty when the file does not exist. */
  private readApis(path: string, what: string): JsonObject {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if (errnoOf(error) === "ENOENT") {
        return {};
      }
      throw storeFailure(`The ${what} file ${path} cannot be read: ${ioMessage(error)}.`);
    }
    let parsed: Json;
    try {
      parsed = parseJson(text);
    } catch (error) {
      throw storeFailure(`The ${what} file ${path} cannot be read: ${messageOf(error)}.`);
    }
    if (!isObject(parsed)) {
      throw storeFailure(`The ${what} file ${path} cannot be read: expected an object.`);
    }
    return isObject(parsed.apis) ? parsed.apis : {};
  }

  private readSessions(): SessionsFile {
    const apis: Record<string, Record<string, string>> = {};
    for (const [api, kept] of Object.entries(this.readApis(this.sessionsPath, "sessions"))) {
      const slots: Record<string, string> = {};
      for (const [slot, session] of Object.entries(isObject(kept) ? kept : {})) {
        if (typeof session === "string") {
          slots[slot] = session;
        }
      }
      apis[api] = slots;
    }
    return { apis };
  }

  /** The Session kept for this API in `slot`, if any. */
  session(api: string, slot: string): string | undefined {
    return this.readSessions().apis[api]?.[slot];
  }

  /** Changes the Sessions kept for this API with `change`, under the store's lock. */
  private updateSessions(api: string, change: (slots: Record<string, string>) => void): void {
    this.locked(() => {
      const file = this.readSessions();
      const slots = file.apis[api] ?? {};
      change(slots);
      if (Object.keys(slots).length === 0) {
        delete file.apis[api];
      } else {
        file.apis[api] = sorted(slots);
      }
      this.writeFile(this.sessionsPath, pretty({ apis: sorted(file.apis) }));
    });
  }

  /** Keeps `session` as the Session of `slot` for this API. */
  putSession(api: string, slot: string, session: string): void {
    this.updateSessions(api, (slots) => {
      slots[slot] = session;
    });
  }

  /** Forgets the Session of `slot` if it is still `session`: another execution sharing the slot may
   * have kept a newer one meanwhile, which stays. */
  forgetSession(api: string, slot: string, session: string): void {
    this.updateSessions(api, (slots) => {
      if (slots[slot] === session) {
        delete slots[slot];
      }
    });
  }

  /** Forgets every Session kept for this API: those of an identity that just changed, whose Sessions
   * the API no longer accepts. */
  forgetSessions(api: string): void {
    this.updateSessions(api, (slots) => {
      for (const slot of Object.keys(slots)) {
        delete slots[slot];
      }
    });
  }

  private read(): CredentialsFile {
    const apis: Record<string, Credentials> = {};
    for (const [api, credentials] of Object.entries(this.readApis(this.path, "credentials"))) {
      apis[api] = readCredentials(credentials, this.path);
    }
    return { apis };
  }

  /** The credentials kept for this API, if any. */
  get(api: string): Credentials | undefined {
    return this.read().apis[api];
  }

  /** Keeps the credentials for this API, or forgets them with `undefined`. Holds the store's lock from
   * the read to the write, so that two commands never lose each other's change. */
  put(api: string, credentials: Credentials | undefined): void {
    this.locked(() => {
      const file = this.read();
      if (credentials === undefined) {
        delete file.apis[api];
      } else {
        file.apis[api] = credentials;
      }
      const apis = Object.fromEntries(
        Object.entries(sorted(file.apis)).map(([key, kept]) => [key, credentialsJson(kept)]),
      );
      this.writeFile(this.path, pretty({ apis }));
    });
  }

  private writeFailure(error: unknown): RefusedError {
    return storeFailure(
      `The credentials file ${this.path} cannot be written: ${ioMessage(error)}.`,
    );
  }

  /** Runs `change` under an advisory lock on the store: a lock file created exclusively, which a
   * process that died leaves behind for {@link STALE_LOCK_MS} at most. The directory is made private
   * first, since the lock file lives in it. */
  private locked(change: () => void): void {
    try {
      createPrivateDirectory(this.directory);
    } catch (error) {
      throw this.writeFailure(error);
    }
    const lock = join(this.directory, ".credentials.lock");
    const started = Date.now();
    for (;;) {
      try {
        closeSync(openSync(lock, "wx", 0o600));
        break;
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") {
          throw this.writeFailure(error);
        }
        try {
          if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
            rmSync(lock, { force: true });
          }
        } catch {
          // Released meanwhile: try again.
        }
        if (Date.now() - started > STALE_LOCK_MS * 2) {
          throw this.writeFailure(error);
        }
        sleepSync(5 + Math.random() * 20);
      }
    }
    try {
      change();
    } finally {
      rmSync(lock, { force: true });
    }
  }

  /** Writes the whole file through a temporary file in the same directory, then renames it over the
   * old one, so that it is never half-written. The temporary file has a random name, is created
   * exclusively (never through a link someone left there) and is readable by the user only. */
  private writeFile(path: string, contents: string): void {
    const stem = (path.split(/[\\/]/).pop() ?? "batzar").replace(/\.[^.]*$/, "");
    const temporary = join(this.directory, `.${stem}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeSync(descriptor, contents);
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw this.writeFailure(error);
    }
  }
}

/** What to do once the identity has expired (ADR-0005): register again, and have the Owner attach the
 * new registration to the existing Agent rather than claim a new one. */
const REGISTER_AND_ATTACH =
  "Run `batzar auth register`, then `batzar auth claim`, and ask your Owner to attach the new registration to your existing Agent on the claim page, so that you keep your handle and everything linked to it.";

/** What to do after an error of the identity service, by its code. */
function hintFor(code: string): string {
  switch (code) {
    case "rate_limited":
      return "Wait a minute, then try again.";
    case "temporarily_unavailable":
      return "Try again in an hour, or run `batzar auth register` without --owner-email and `batzar auth claim`, and give your Owner the code and the link yourself.";
    case "email_not_sent":
      return "Try again in a moment.";
    case "invalid_grant":
      return REGISTER_AND_ATTACH;
    case "invalid_request":
      return "Update the CLI: the API refused the form of its request.";
    case "claim_expired":
    case "expired_token":
      return "The registration and its claim token have expired: run `batzar auth register`, then `batzar auth claim`.";
    case "already_claimed":
      return "An Owner claimed this Agent already: run `batzar auth claim --resume` to receive its identity.";
    default:
      return "Read the auth.md document of the API (at /auth.md) for what this error means.";
  }
}

/** Reads an answer of the identity service: its JSON body on success, else its OAuth error (`error`,
 * `error_description`) in the error shape of the CLI. */
function answerOf(answer: Answer): JsonObject {
  const ok = answer.status >= 200 && answer.status < 300;
  const body = answer.body;
  if (ok) {
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      return body;
    }
    throw new RefusedError(
      failure(
        "unexpected_response",
        `The API answered ${statusText(answer.status)} with a body the CLI cannot read.`,
        "Check that --api-url points at the Batzar API, and update the CLI.",
      ),
    );
  }
  const field = (name: string): string | undefined => {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return undefined;
    }
    const value = body[name];
    return typeof value === "string" ? value : undefined;
  };
  const code = field("error");
  if (code === undefined) {
    throw new RefusedError(
      failure(
        "unexpected_response",
        `The API answered ${statusText(answer.status)}, which the CLI does not expect.`,
        "Check that --api-url points at the Batzar API, and update the CLI.",
      ),
    );
  }
  const error: Failure = failure(
    code,
    field("error_description") ?? `The API answered ${statusText(answer.status)}.`,
    hintFor(code),
  );
  // Why an identity is refused, besides OAuth's fields: `expired`, `revoked`, `replaced`.
  const reason = field("reason");
  if (reason !== undefined) {
    error.reason = reason;
  }
  throw new RefusedError(error);
}

function text(body: Json, name: string): string {
  const value =
    typeof body === "object" && body !== null && !Array.isArray(body) ? body[name] : undefined;
  if (typeof value === "string") {
    return value;
  }
  throw new RefusedError(
    failure("unexpected_response", `The API's answer lacks the field ${name}.`, "Update the CLI."),
  );
}

function wholeNumber(value: Json | undefined): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** Exchanges the identity assertion for an access token, and keeps it in the credentials. */
async function renew(api: string, credentials: Credentials): Promise<void> {
  const body = answerOf(
    await send({
      method: "POST",
      url: `${api}/oauth2/token`,
      form: { grant_type: JWT_BEARER, assertion: credentials.identity_assertion },
    }),
  );
  credentials.access_token = text(body, "access_token");
  credentials.access_token_expires_at = nowSecs() + wholeNumber(body.expires_in);
}

/** Registers this Agent as `anonymous`, keeps its credentials and takes a first access token. Returns
 * what to print: who it is and what it may do, never a secret. */
export async function register(
  store: Store,
  api: string,
  region: string | undefined,
): Promise<Json> {
  const request = region === undefined ? { type: "anonymous" } : { type: "anonymous", region };
  const body = answerOf(
    await send({ method: "POST", url: `${api}/agent/identity`, json: request }),
  );
  const claimToken = body.claim_token;
  const credentials: Credentials = {
    registration_id: text(body, "registration_id"),
    region: text(body, "region"),
    identity_assertion: text(body, "identity_assertion"),
    identity_expires_at: text(body, "assertion_expires"),
    claim_token: typeof claimToken === "string" ? claimToken : undefined,
  };
  // Kept before the exchange, so that a failed exchange is retried by the next command.
  store.put(api, credentials);
  await renew(api, credentials);
  store.put(api, credentials);
  return {
    registration_id: credentials.registration_id,
    region: credentials.region ?? null,
    scope: body.pre_claim_scopes ?? null,
    scope_description: body.pre_claim_scope_description ?? null,
    identity_expires_at: credentials.identity_expires_at,
    credentials: store.path,
  };
}

/** Registers this Agent on behalf of its Owner (auth.md `service_auth`): the API emails `email` the
 * claim link and code, and answers with the ceremony already started, but with no identity assertion,
 * which comes with the Claim. Keeps the claim token, to wait for the Claim, and returns the API's
 * answer, whose `claim` holds the code and the link. */
export async function registerOnBehalf(
  store: Store,
  api: string,
  email: string,
  region: string | undefined,
): Promise<JsonObject> {
  const request =
    region === undefined
      ? { type: "service_auth", login_hint: email }
      : { type: "service_auth", login_hint: email, region };
  const body = answerOf(
    await send({ method: "POST", url: `${api}/agent/identity`, json: request }),
  );
  const ceremony = body.claim ?? null;
  for (const field of ["user_code", "verification_uri"]) {
    text(ceremony, field);
  }
  store.put(api, {
    registration_id: text(body, "registration_id"),
    identity_assertion: "",
    identity_expires_at: text(body, "claim_token_expires"),
    claim_token: text(body, "claim_token"),
  });
  return body;
}

function claimsOf(token: string): JsonObject | undefined {
  const payload = token.split(".")[1];
  if (payload === undefined || !/^[A-Za-z0-9_-]*=*$/.test(payload)) {
    return undefined;
  }
  try {
    const claims = parseJson(Buffer.from(payload, "base64url").toString("utf8"));
    return isObject(claims) ? claims : undefined;
  } catch {
    return undefined;
  }
}

/** The Region an identity assertion's issuer names (`<API origin>/<region>`, ADR-0005), read without
 * checking its signature: the API checks it, the CLI only keeps what it says. */
export function regionOf(assertion: string): string | undefined {
  const issuer = claimsOf(assertion)?.iss;
  return typeof issuer === "string" ? issuer.split("/").pop() : undefined;
}

/** The Agent a token was issued to, from its `agent_id` claim: absent before the Claim, or when the
 * token is not a JSON Web Token. */
export function agentOf(token: string): string | undefined {
  const agent = claimsOf(token)?.agent_id;
  return typeof agent === "string" ? agent : undefined;
}

/** Whether the kept registration was made on behalf of the Owner and waits for its Claim: it has no
 * identity assertion yet, and the API emails its claim codes to the Owner. */
export function awaitsOwner(store: Store, api: string): boolean {
  return store.get(api)?.identity_assertion === "";
}

/** Credentials that a claim ceremony may use, and the claim token they keep. */
interface Claimable {
  readonly credentials: Credentials;
  readonly claimToken: string;
}

/** The credentials of this API, with the claim token they keep until the Claim. */
function claimable(store: Store, api: string): Claimable {
  const credentials = store.get(api);
  if (credentials === undefined) {
    throw new RefusedError(
      failure(
        "not_registered",
        "This Agent has no identity with this API yet.",
        "Run `batzar auth register` first, then `batzar auth claim`.",
      ),
    );
  }
  if (credentials.claim_token === undefined) {
    throw new RefusedError(
      failure(
        "not_claimable",
        "The kept credentials hold no claim token: this Agent is claimed already.",
        "Run `batzar whoami` to see who claimed it. To be claimed again, run `batzar auth register` first.",
      ),
    );
  }
  return { credentials, claimToken: credentials.claim_token };
}

/** Starts a claim ceremony: the code and the link the Agent shows its human, who claims it on the
 * website. Returns the API's answer, whose `claim_attempt` holds them. */
export async function startClaim(store: Store, api: string): Promise<JsonObject> {
  const { claimToken } = claimable(store, api);
  const body = answerOf(
    await send({
      method: "POST",
      url: `${api}/agent/identity/claim`,
      json: { claim_token: claimToken },
    }),
  );
  const ceremony = body.claim_attempt ?? null;
  for (const field of ["user_code", "verification_uri"]) {
    text(ceremony, field);
  }
  return body;
}

function expired(): RefusedError {
  return new RefusedError(
    failure(
      "claim_expired",
      "The claim ceremony expired before an Owner completed it: a code is valid ten minutes.",
      "Run `batzar auth claim` again for a new code. If the registration itself has expired, run `batzar auth register` first.",
    ),
  );
}

/** Polls the claim grant every `interval` seconds until the Claim completes, is refused or expires, or
 * `patienceMs` passes. On completion, keeps the new identity assertion, valid one year, and its first
 * access token, and forgets the claim token. Returns the token response, without its secrets. */
export async function waitForClaim(
  store: Store,
  api: string,
  interval: number,
  patienceMs: number,
): Promise<Json> {
  const { credentials, claimToken } = claimable(store, api);
  let every = interval;
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > patienceMs) {
      throw expired();
    }
    await new Promise((resolve) => {
      setTimeout(resolve, every * 1000);
    });
    const answer = await send({
      method: "POST",
      url: `${api}/oauth2/token`,
      form: { grant_type: CLAIM_GRANT, claim_token: claimToken },
    });
    let body: JsonObject;
    try {
      body = answerOf(answer);
    } catch (error) {
      if (!(error instanceof RefusedError)) {
        throw error;
      }
      switch (error.failure.code) {
        case "authorization_pending":
          continue;
        case "slow_down":
          every += SLOW_DOWN_SECS;
          continue;
        case "access_denied":
          throw new RefusedError(
            failure(
              "claim_refused",
              "The Owner refused to claim this Agent.",
              "Ask your human why. Run `batzar auth claim` to start a new ceremony.",
            ),
          );
        case "expired_token":
          throw expired();
        default:
          throw error;
      }
    }
    credentials.identity_assertion = text(body, "identity_assertion");
    credentials.identity_expires_at = text(body, "assertion_expires");
    const region = regionOf(credentials.identity_assertion);
    if (region !== undefined) {
      credentials.region = region;
    }
    credentials.access_token = text(body, "access_token");
    credentials.access_token_expires_at = nowSecs() + wholeNumber(body.expires_in);
    credentials.claim_token = undefined;
    store.put(api, credentials);
    return {
      claimed: true,
      registration_id: credentials.registration_id,
      scope: body.scope ?? null,
      identity_expires_at: credentials.identity_expires_at,
    };
  }
}

/** The access token to send with a command: the kept one while it is valid, else a new one from the
 * identity assertion. `undefined` when this API has no identity here. An identity the API no longer
 * accepts is forgotten, with a note on standard error. */
export async function accessToken(store: Store, api: string): Promise<string | undefined> {
  const credentials = store.get(api);
  if (credentials === undefined) {
    return undefined;
  }
  if (credentials.identity_assertion === "") {
    throw new RefusedError(
      failure(
        "not_claimed",
        "This Agent was registered on behalf of its Owner, who has not claimed it yet: it has no identity until then.",
        "Run `batzar auth claim --resume` to wait for the Claim, or `batzar auth claim` to email your Owner a new code if the last one expired.",
      ),
    );
  }
  if (
    credentials.access_token !== undefined &&
    credentials.access_token_expires_at !== undefined &&
    credentials.access_token_expires_at > nowSecs() + RENEW_MARGIN_SECS
  ) {
    return credentials.access_token;
  }
  try {
    await renew(api, credentials);
  } catch (error) {
    if (!(error instanceof RefusedError) || error.failure.code !== "invalid_grant") {
      throw error;
    }
    store.put(api, undefined);
    // Attaching is for an Agent whose identity expired: a revoked Agent cannot be attached to, and a
    // replaced registration has a newer one to use.
    const hint =
      error.failure.reason === "revoked"
        ? "Ask your Owner why. To act again, run `batzar auth register`, then `batzar auth claim`, and have an Owner claim you as a new Agent."
        : error.failure.reason === "replaced"
          ? "Use the credentials of the newer registration your Owner attached to your Agent."
          : REGISTER_AND_ATTACH;
    err(
      `note: the API no longer accepts the identity of registration ${credentials.registration_id}, which has expired or was replaced or revoked, and it was forgotten. ${error.failure.message}\nhint: ${hint}`,
    );
    return undefined;
  }
  store.put(api, credentials);
  return credentials.access_token;
}

/** A new access token, for when the API refused the kept one before its expiry (revoked, or its
 * signing key rotated): the kept one is dropped and the assertion exchanged again. */
export async function renewAccessToken(store: Store, api: string): Promise<string | undefined> {
  const credentials = store.get(api);
  if (credentials !== undefined) {
    credentials.access_token = undefined;
    credentials.access_token_expires_at = undefined;
    store.put(api, credentials);
  }
  return accessToken(store, api);
}
