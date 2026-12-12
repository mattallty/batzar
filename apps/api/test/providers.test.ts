import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  apiError,
  freshAddress,
  freshMailbox,
  fromSite,
  postFromSite,
  signInWith,
  signUp,
  site,
  startProviderSignIn as start,
  providerCallback as callback,
} from "./ceremony.ts";
import type { Call, ProviderReturn as Returned, SignedIn } from "./ceremony.ts";
import { clock, providers, seed, sendWith } from "./harness/index.ts";
import type { ProviderPerson, Settings } from "./harness/index.ts";

// Sign-in with GitHub and Google (ADR-0032), through the HTTP API as the website calls it, with
// the harness's stand-ins for the providers: who signed in at the provider is the test's choice.

const both: ReadonlyArray<"github" | "google"> = ["github", "google"];

const Offered = z.object({ providers: z.array(z.object({ id: z.string(), name: z.string() })) });
const Linked = z.object({
  providers: z.array(z.object({ id: z.string(), name: z.string(), linked_at: z.iso.datetime() })),
});
const Session = z.object({ owner: z.object({ id: z.string(), email: z.string() }) });

let people = 0;

/** Someone with an account at the provider, under `email`, whose address it verified or not. */
function person(email: string, verified = true): ProviderPerson {
  people++;
  return { id: String(4_000_000 + people), email, verified, name: "Ada Lovelace" };
}

/** The session cookie of a sign-in that went back to the website signed in. */
function signedIn(returned: Returned): string {
  expect(returned.status).toBe(302);
  expect(returned.location.searchParams.get("error")).toBeNull();
  expect(returned.cookie).toMatch(/session_token=/);
  return returned.cookie;
}

/** The code of a sign-in that went back to the sign-in page, which signed nobody in. */
function refused(returned: Returned): string | null {
  expect(returned.status).toBe(302);
  expect(`${returned.location.origin}${returned.location.pathname}`).toBe(`${site}/sign-in`);
  expect(returned.cookie).not.toMatch(/session_token=/);
  return returned.location.searchParams.get("error");
}

async function sessionOf(cookie: string) {
  const answer = await fromSite("/auth/session", { cookie });
  expect(answer.status).toBe(200);
  return Session.parse(await answer.json()).owner;
}

async function linked(owner: SignedIn | { cookie: string }) {
  const answer = await fromSite("/auth/account/providers", { cookie: owner.cookie });
  expect(answer.status).toBe(200);
  return Linked.parse(await answer.json()).providers.map((provider) => provider.id);
}

function unlink(owner: { cookie: string }, provider: string): Promise<Response> {
  return postFromSite(`/auth/account/providers/${provider}/unlink`, {}, { cookie: owner.cookie });
}

/** A request from the website to the API run with `settings`. */
function fromSiteWith(settings: Settings, path: string, init: Call = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("origin", site);
  headers.set("cf-connecting-ip", freshAddress());
  if (init.cookie !== undefined) {
    headers.set("cookie", init.cookie);
  }
  return sendWith(settings, `${site}${path}`, { ...init, headers });
}

let slugs = 0;

/** Invites `email` to a new Workspace of a new Owner. */
async function invite(email: string): Promise<void> {
  const founder = await signUp();
  slugs++;
  const workspace = await postFromSite(
    "/auth/workspaces",
    { name: "Research", slug: `providers-${String(slugs)}-${Date.now().toString(36)}` },
    { cookie: founder.cookie },
  );
  expect(workspace.status).toBe(201);
  const { id } = z.object({ id: z.string() }).parse(await workspace.json());
  const invited = await postFromSite(
    `/auth/workspaces/${id}/invitations`,
    { email },
    { cookie: founder.cookie },
  );
  expect(invited.status).toBe(201);
}

describe("the providers a deployment offers", () => {
  test("are GitHub and Google where both are set up, and asked for the address and name only", async () => {
    const offered = await fromSite("/auth/providers");
    expect(offered.status).toBe(200);
    expect(Offered.parse(await offered.json()).providers).toEqual([
      { id: "github", name: "GitHub" },
      { id: "google", name: "Google" },
    ]);

    const github = providers.readAuthorization((await start("github")).url);
    expect(github.scopes.toSorted()).toEqual(["read:user", "user:email"]);
    // The provider calls back through the website's relay of /auth/*, where the cookie lives.
    expect(github.redirectUri).toBe(`${site}/auth/callback/github`);
    const google = providers.readAuthorization((await start("google")).url);
    expect(google.scopes.toSorted()).toEqual(["email", "openid", "profile"]);
    expect(google.redirectUri).toBe(`${site}/auth/callback/google`);
  });

  test("leave out a provider whose settings are missing, and the server starts without them", async () => {
    const withoutGitHub: Settings = {
      OAUTH_GITHUB_CLIENT_ID: undefined,
      OAUTH_GITHUB_CLIENT_SECRET: "",
    };
    const offered = await fromSiteWith(withoutGitHub, "/auth/providers");
    expect(offered.status).toBe(200);
    expect(Offered.parse(await offered.json()).providers.map((p) => p.id)).toEqual(["google"]);
    const started = await fromSiteWith(withoutGitHub, "/auth/providers/github/sign-in", {
      method: "POST",
    });
    expect(started.status).toBe(404);
    expect(await apiError(started)).toBe("provider_not_offered");

    const withNone: Settings = {
      OAUTH_GITHUB_CLIENT_ID: undefined,
      OAUTH_GITHUB_CLIENT_SECRET: undefined,
      OAUTH_GOOGLE_CLIENT_ID: undefined,
      OAUTH_GOOGLE_CLIENT_SECRET: undefined,
    };
    const none = await fromSiteWith(withNone, "/auth/providers");
    expect(Offered.parse(await none.json()).providers).toEqual([]);
    const health = await fromSiteWith(withNone, "/v1/health");
    expect(health.status).toBe(200);
  });

  test("start a sign-in only from the website, back to one of its pages", async () => {
    const elsewhere = await postFromSite(
      "/auth/providers/github/sign-in",
      {},
      { origin: "https://elsewhere.test" },
    );
    expect(elsewhere.status).toBe(403);
    expect(await apiError(elsewhere)).toBe("forbidden_origin");
    for (const returnTo of ["https://elsewhere.test/", "//elsewhere.test/", "account"]) {
      const answer = await postFromSite("/auth/providers/github/sign-in", { return_to: returnTo });
      expect(answer.status).toBe(400);
    }
    const malformed = await fromSite("/auth/providers/github/sign-in", {
      method: "POST",
      body: "not json",
    });
    expect(await apiError(malformed)).toBe("invalid_request");
    const bare = await fromSite("/auth/providers/github/sign-in", { method: "POST" });
    expect(bare.status).toBe(200);
    const unknown = await postFromSite("/auth/providers/gitlab/sign-in", {});
    expect(await apiError(unknown)).toBe("provider_not_offered");

    const email = freshMailbox();
    await seed.admit(email);
    // As long as the consent screen of an MCP client may make it, with the client's whole request.
    const returnTo = `/claim?state=${"a".repeat(2000)}`;
    const started = await start("github", { return_to: returnTo });
    const back = await callback(
      providers.signInAtProvider(started.url, person(email)),
      started.cookie,
    );
    signedIn(back);
    expect(back.location.href).toBe(`${site}${returnTo}`);
  });
});

describe.each(both)("a new address, signing in with %s", (provider) => {
  test("creates its account when an Operator admitted it", async () => {
    const email = freshMailbox();
    await seed.admit(email);
    const cookie = signedIn(await signInWith(provider, person(email)));
    expect((await sessionOf(cookie)).email).toBe(email);
    expect(await linked({ cookie })).toEqual([provider]);
  });

  test("creates its account when a Workspace invited it", async () => {
    const email = freshMailbox();
    await invite(email);
    const cookie = signedIn(await signInWith(provider, person(email)));
    expect((await sessionOf(cookie)).email).toBe(email);
  });

  test("joins the Waitlist, verified, when neither admitted nor invited", async () => {
    const email = freshMailbox();
    const operator = await signUp();
    expect(refused(await signInWith(provider, person(email)))).toBe("waitlisted");

    const listed = await fromSiteWith(
      { OPERATOR_OWNER_IDS: operator.ownerId },
      "/auth/operator/waitlist?limit=200",
      { cookie: operator.cookie },
    );
    expect(listed.status).toBe(200);
    const entry = z
      .object({
        entries: z.array(
          z.object({ email: z.string(), joined_by: z.string(), verified: z.boolean() }),
        ),
      })
      .parse(await listed.json())
      .entries.find((each) => each.email === email);
    expect(entry).toEqual({ email, joined_by: provider, verified: true });
  });

  test("is refused when the provider did not verify it, and creates nothing", async () => {
    const email = freshMailbox();
    await seed.admit(email);
    const unverified = person(email, false);
    expect(refused(await signInWith(provider, unverified))).toBe("email_not_verified");
    // Once the provider verifies it, the same account at the provider creates the Owner's.
    const cookie = signedIn(await signInWith(provider, { ...unverified, verified: true }));
    expect((await sessionOf(cookie)).email).toBe(email);
  });

  test("stays off the Waitlist when the provider did not verify it", async () => {
    const email = freshMailbox();
    const operator = await signUp();
    expect(refused(await signInWith(provider, person(email, false)))).toBe("email_not_verified");
    const listed = await fromSiteWith(
      { OPERATOR_OWNER_IDS: operator.ownerId },
      "/auth/operator/waitlist?limit=200",
      { cookie: operator.cookie },
    );
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await listed.json())).not.toContain(email);
  });
});

describe.each(both)("an address that has an account, signing in with %s", (provider) => {
  test("signs in to it when verified, and the account remembers the provider", async () => {
    const owner = await signUp();
    const { email } = await sessionOf(owner.cookie);
    const who = person(email);
    const cookie = signedIn(await signInWith(provider, who));
    expect((await sessionOf(cookie)).id).toBe(owner.ownerId);
    expect(await linked(owner)).toEqual([provider]);
    // The next sign-in finds the link.
    const again = signedIn(await signInWith(provider, who));
    expect((await sessionOf(again)).id).toBe(owner.ownerId);
  });

  test("is refused when the provider did not verify it, and links nothing", async () => {
    const owner = await signUp();
    const { email } = await sessionOf(owner.cookie);
    expect(refused(await signInWith(provider, person(email, false)))).toBe("email_not_verified");
    expect(await linked(owner)).toEqual([]);
  });
});

describe("a signed-in Owner's providers", () => {
  test("are listed and unlinked, and the emailed code still signs in", async () => {
    const owner = await signUp();
    const { email } = await sessionOf(owner.cookie);
    signedIn(await signInWith("github", person(email)));
    signedIn(await signInWith("google", person(email)));
    expect(await linked(owner)).toEqual(["github", "google"]);

    const unlinked = await unlink(owner, "github");
    expect(unlinked.status).toBe(200);
    expect(await linked(owner)).toEqual(["google"]);
    expect(await apiError(await unlink(owner, "github"))).toBe("provider_not_linked");
    expect((await unlink(owner, "google")).status).toBe(200);
    expect(await linked(owner)).toEqual([]);

    const byCode = await signUp(email);
    expect(byCode.ownerId).toBe(owner.ownerId);
  });

  test("are unlinked only after a recent sign-in, from the website", async () => {
    const owner = await signUp();
    const { email } = await sessionOf(owner.cookie);
    signedIn(await signInWith("github", person(email)));
    const elsewhere = await postFromSite(
      "/auth/account/providers/github/unlink",
      {},
      { cookie: owner.cookie, origin: "https://elsewhere.test" },
    );
    expect(await apiError(elsewhere)).toBe("forbidden_origin");
    expect(await apiError(await unlink({ cookie: "" }, "github"))).toBe("not_signed_in");

    await clock.advance(11 * 60 * 1000);
    const stale = await unlink(owner, "github");
    expect(stale.status).toBe(403);
    expect(await apiError(stale)).toBe("recent_sign_in_required");
    expect(await linked(owner)).toEqual(["github"]);
  });

  test("go with the account when it is deleted", async () => {
    const owner = await signUp();
    const { email } = await sessionOf(owner.cookie);
    const who = person(email);
    signedIn(await signInWith("github", who));
    const deleted = await postFromSite("/auth/account/delete", { email }, { cookie: owner.cookie });
    expect(deleted.status).toBe(200);

    // The same GitHub account reaches no account: it waits, as any new address does.
    expect(refused(await signInWith("github", who))).toBe("waitlisted");
    await seed.admit(email);
    const cookie = signedIn(await signInWith("github", who));
    const created = await sessionOf(cookie);
    expect(created.id).not.toBe(owner.ownerId);
    expect(await linked({ cookie })).toEqual(["github"]);
  });
});

describe("a sign-in that does not come back as it started", () => {
  test("returns to the sign-in page, signed out", async () => {
    const email = freshMailbox();
    await seed.admit(email);
    // Back in another browser, without the cookie of its state.
    const started = await start("github");
    const elsewhere = await callback(providers.signInAtProvider(started.url, person(email)), "");
    expect(refused(elsewhere)).toBe("sign_in_expired");
    // Declined at the provider.
    const google = await start("google");
    const declined = new URL(providers.signInAtProvider(google.url, person(email)));
    declined.searchParams.delete("code");
    declined.searchParams.set("error", "access_denied");
    expect(refused(await callback(declined.href, google.cookie))).toBe("sign_in_cancelled");
  });

  test("ends the session the browser held before", async () => {
    const before = await signUp();
    const email = freshMailbox();
    await seed.admit(email);
    const after = signedIn(await signInWith("github", person(email), before.cookie));
    expect((await sessionOf(after)).email).toBe(email);
    const old = await fromSite("/auth/session", { cookie: before.cookie });
    expect(old.status).toBe(401);
  });
});
