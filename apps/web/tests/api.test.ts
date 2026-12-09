import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { apiOf } from "../src/api.ts";

// How the website reaches the API at its configured address (src/api.ts): what reaches the API of
// a request built on the website's address.

/**
 * The request that reaches the API when the website sends `request` with `settings`, as it
 * answers `visitor`: by default, the request itself, relayed as `/auth/*` is.
 */
async function sent(
  settings: Parameters<typeof apiOf>[0],
  request: Request,
  visitor: Request = request,
): Promise<Request> {
  const fetched = vi.fn((_input: Request) => Promise.resolve(new Response(null, { status: 204 })));
  vi.stubGlobal("fetch", fetched);
  await apiOf(settings, visitor).fetch(request);
  const [call] = fetched.mock.calls;
  if (call === undefined) {
    throw new Error("Nothing reached the API.");
  }
  return call[0];
}

/** A request of a browser that claims an address and a secret of its own. */
function claimed(): Request {
  return new Request("https://batzar.test/auth/code", {
    headers: {
      "cf-connecting-ip": "203.0.113.7",
      "x-batzar-visitor-address": "198.51.100.1",
      "x-batzar-site-secret": "a-guess",
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the API at its configured address", () => {
  test("receives the path, query, method, headers, body and redirect mode of the request", async () => {
    const request = await sent(
      { API_ORIGIN: "https://api.batzar.test" },
      new Request("https://batzar.test/auth/code?region=eu", {
        method: "POST",
        headers: {
          cookie: "a=b",
          origin: "https://batzar.test",
          "content-type": "application/json",
        },
        body: '{"email":"ada@example.test"}',
        redirect: "manual",
      }),
    );

    expect(request.url).toBe("https://api.batzar.test/auth/code?region=eu");
    expect(request.method).toBe("POST");
    expect(request.headers.get("cookie")).toBe("a=b");
    expect(request.headers.get("origin")).toBe("https://batzar.test");
    expect(request.redirect).toBe("manual");
    expect(await request.text()).toBe('{"email":"ada@example.test"}');
    expect(request.headers.get("cf-access-client-id")).toBeNull();
  });

  test("receives the service token of Access where the website has one, as on staging", async () => {
    const request = await sent(
      {
        API_ORIGIN: "https://api.staging.batzar.test",
        API_ACCESS_CLIENT_ID: "id.access",
        API_ACCESS_CLIENT_SECRET: "secret",
      },
      new Request("https://staging.batzar.test/auth/session"),
    );

    expect(request.url).toBe("https://api.staging.batzar.test/auth/session");
    expect(request.headers.get("cf-access-client-id")).toBe("id.access");
    expect(request.headers.get("cf-access-client-secret")).toBe("secret");
  });

  test("receives the visitor's address with the website's secret, where the website has one", async () => {
    const visitor = new Request("https://batzar.test/projects", {
      headers: { "cf-connecting-ip": "203.0.113.7" },
    });
    const request = await sent(
      { API_ORIGIN: "https://api.batzar.test", SITE_SECRET: "a-secret-of-the-website" },
      new Request("https://batzar.test/v1/projects"),
      visitor,
    );

    expect(request.headers.get("x-batzar-visitor-address")).toBe("203.0.113.7");
    expect(request.headers.get("x-batzar-site-secret")).toBe("a-secret-of-the-website");
  });

  test("passes on no address that the browser claims", async () => {
    const without = await sent({ API_ORIGIN: "https://api.batzar.test" }, claimed());
    expect(without.headers.get("x-batzar-visitor-address")).toBeNull();
    expect(without.headers.get("x-batzar-site-secret")).toBeNull();

    const withSecret = await sent(
      { API_ORIGIN: "https://api.batzar.test", SITE_SECRET: "a-secret-of-the-website" },
      claimed(),
    );
    expect(withSecret.headers.get("x-batzar-visitor-address")).toBe("203.0.113.7");
    expect(withSecret.headers.get("x-batzar-site-secret")).toBe("a-secret-of-the-website");
  });
});
