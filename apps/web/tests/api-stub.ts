// A stand-in for the API Worker, which the website reaches through its `API` service binding.
// It knows one signed-in Owner, whose session cookie is `batzar-eu.session_token=signed-in`,
// two claim ceremonies, `clk_pending` and `clk_completed`, and echoes every other request so
// that tests see what the website forwarded.

const session = {
  owner: { id: "own_stub", name: "Ada", email: "ada@example.test" },
  region: "eu",
  personal_workspace: { id: "ws_stub", slug: "w-abcd2345", name: "Ada's Workspace" },
  signed_in_at: new Date(0).toISOString(),
  recent_sign_in: false,
  passkeys: [
    {
      id: "pk_stub",
      name: "Work laptop",
      created_at: "2026-12-01T09:00:00.000Z",
      last_used_at: "2026-12-05T18:30:00.000Z",
    },
  ],
};

function claimPage(state: string) {
  return {
    claim: { state, expires_at: "2026-12-06T20:10:00.000Z" },
    workspaces: [{ id: "ws_stub", slug: "w-abcd2345", name: "Ada's Workspace" }],
    projects: [],
    agents: { count: 3, limit: 25 },
  };
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const cookie = request.headers.get("cookie") ?? "";
    if (url.pathname === "/auth/code/options") {
      return Response.json({ turnstile_site_key: "1x00000000000000000000AA" });
    }
    if (url.pathname === "/auth/session") {
      // The session is extended, as Better Auth does once a day.
      return cookie.includes("batzar-eu.session_token=signed-in")
        ? Response.json(session, {
            headers: { "Set-Cookie": "batzar-eu.session_token=extended; Path=/; HttpOnly" },
          })
        : Response.json({ code: "not_signed_in" }, { status: 401 });
    }
    if (url.pathname === "/auth/claim" && request.method === "GET") {
      const attempt = url.searchParams.get("attempt");
      if (!cookie.includes("batzar-eu.session_token=signed-in")) {
        return Response.json({ code: "not_signed_in" }, { status: 401 });
      }
      return attempt === "clk_pending" || attempt === "clk_completed"
        ? Response.json(claimPage(attempt.slice(4)))
        : Response.json({ code: "claim_not_found" }, { status: 404 });
    }
    return Response.json({
      method: request.method,
      path: url.pathname,
      cookie,
      body: await request.text(),
    });
  },
};
