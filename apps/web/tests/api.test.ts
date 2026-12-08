import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { apiOf } from "../src/api.ts";

// How the website reaches the API at its configured address (src/api.ts): what reaches the API of
// a request built on the website's address.

/** The request that reaches the API when the website sends `request` with `settings`. */
async function sent(settings: Parameters<typeof apiOf>[0], request: Request): Promise<Request> {
  const fetched = vi.fn((_input: Request) => Promise.resolve(new Response(null, { status: 204 })));
  vi.stubGlobal("fetch", fetched);
  await apiOf(settings).fetch(request);
  const [call] = fetched.mock.calls;
  if (call === undefined) {
    throw new Error("Nothing reached the API.");
  }
  return call[0];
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
});
