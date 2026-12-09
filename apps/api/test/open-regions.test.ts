import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  api,
  claimedAgent,
  freshMailbox,
  fromAgent,
  fromSite,
  human,
  json,
  postFromSite,
} from "./ceremony.ts";
import { bothRegionsOpen, openRegions } from "./harness/index.ts";

// The Regions a deployment opens (ADR-0022): the Workers runtime opens both; the server opens the
// EU alone, and refuses a request that names the US with an error naming the open Regions.

const ApiError = z.object({ code: z.string(), message: z.string(), hint: z.string() });
const OAuthError = z.object({ error: z.string(), error_description: z.string() });

describe.skipIf(bothRegionsOpen)("a deployment that opens one Region", () => {
  test("refuses a sign-up in another Region, naming the open one", async () => {
    const response = await postFromSite("/auth/code", {
      email: freshMailbox(),
      region: "us",
      turnstile_token: human,
    });

    expect(response.status).toBe(400);
    const error = ApiError.parse(await response.json());
    expect(error.code).toBe("region_not_open");
    expect(error.message).toBe("The Region us is not open. The open Regions are: eu.");
  });

  test("refuses to register an Agent in another Region, naming the open one", async () => {
    const response = await json("/agent/identity", { type: "anonymous", region: "us" });

    expect(response.status).toBe(400);
    const error = OAuthError.parse(await response.json());
    expect(error.error).toBe("invalid_request");
    expect(error.error_description).toContain("The open Regions are: eu");
  });

  test("registers an Agent that names no Region in the open one", async () => {
    const response = await json("/agent/identity", { type: "anonymous" });

    expect(response.status).toBe(200);
    expect(z.object({ region: z.string() }).parse(await response.json()).region).toBe("eu");
  });

  test("refuses the sign-in operations of another Region", async () => {
    const response = await fromSite("/auth/us/get-session");

    expect(response.status).toBe(400);
    expect(ApiError.parse(await response.json()).code).toBe("region_not_open");
  });

  test("refuses a Project in another Region before anything is written, naming the open one", async () => {
    const agent = await claimedAgent();
    const asked = { name: "Abroad", slug: "abroad", region: "us" };

    const response = await fromAgent("/v1/projects", {
      method: "POST",
      headers: { authorization: `Bearer ${agent.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(asked),
    });

    expect(response.status).toBe(400);
    const error = ApiError.parse(await response.json());
    expect(error.code).toBe("region_not_open");
    expect(error.message).toBe("The Region us is not open. The open Regions are: eu.");
    // The slug stays free: the refused call wrote nothing.
    const again = await fromAgent("/v1/projects", {
      method: "POST",
      headers: { authorization: `Bearer ${agent.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ ...asked, region: "eu" }),
    });
    expect(again.status).toBe(201);
  });

  test("lists only the open Region as an authorization server", async () => {
    const response = await fromAgent("/.well-known/oauth-protected-resource");
    const metadata = z
      .object({ authorization_servers: z.array(z.string()) })
      .parse(await response.json());

    expect(metadata.authorization_servers).toEqual(openRegions.map((region) => `${api}/${region}`));
  });
});
