// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { TurnstileWidget } from "../src/auth/turnstile.ts";
import { JoinWaitlist } from "../src/components/sign-in/JoinWaitlist.tsx";
import { PasskeyOffer } from "../src/components/sign-in/PasskeyOffer.tsx";
import { SignIn } from "../src/components/sign-in/SignIn.tsx";

// The sign-in and Waitlist islands, used as a person uses them, against the answers the API gives:
// its routes, statuses and codes are those of `apps/api/src/owners`. Only the browser's passkey
// prompt and Cloudflare's widget are played by the test.

/** Cloudflare's widget, which the test lets pass, fail or ask for an interaction. */
const turnstile = vi.hoisted(() => {
  let options: Parameters<TurnstileWidget["render"]>[1] | undefined;
  return {
    resets: 0,
    loads: true,
    widget: {
      render(_container, given) {
        options = given;
        return "widget";
      },
      reset() {
        turnstile.resets += 1;
      },
      remove() {
        options = undefined;
      },
    } satisfies TurnstileWidget,
    options() {
      if (options === undefined) {
        throw new Error("Turnstile is not rendered.");
      }
      return options;
    },
  };
});
vi.mock("../src/auth/turnstile.ts", () => ({
  loadTurnstile: () =>
    turnstile.loads
      ? Promise.resolve(turnstile.widget)
      : Promise.reject(new Error("Turnstile did not load.")),
}));

/** The browser's passkey prompt. */
const webauthn = vi.hoisted(() => ({
  supported: true,
  prompt: (): Promise<object> => Promise.resolve({ id: "credential" }),
}));
vi.mock("@simplewebauthn/browser", () => ({
  browserSupportsWebAuthn: () => webauthn.supported,
  startAuthentication: () => webauthn.prompt(),
  startRegistration: () => webauthn.prompt(),
}));

type Reply =
  | { status?: number; body: unknown }
  | "offline"
  | Promise<{ status?: number; body: unknown }>;

const refusal = (status: number, code: string): Reply => ({
  status,
  body: { code, message: `The API says ${code}.`, hint: "The API's hint." },
});

/** What the API answers on each route; a test changes a route to see a refusal. */
let replies: Map<string, Reply>;
let calls: Array<{ path: string; body: unknown }>;
let left: Array<string>;

beforeEach(() => {
  turnstile.resets = 0;
  turnstile.loads = true;
  webauthn.supported = true;
  webauthn.prompt = () => Promise.resolve({ id: "credential" });
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/sign-in");
  calls = [];
  left = [];
  replies = new Map<string, Reply>([
    [
      "/auth/providers",
      {
        body: {
          providers: [
            { id: "google", name: "Google" },
            { id: "github", name: "GitHub" },
          ],
        },
      },
    ],
    ["/auth/code/options", { body: { turnstile_site_key: "key" } }],
    ["/auth/code", { body: { sent: true, expires_in: 300 } }],
    ["/auth/code/verify", { body: { signed_in: true } }],
    ["/auth/passkey/options", { body: { challenge: "abc" } }],
    ["/auth/passkey/verify", { body: { signed_in: true } }],
    ["/auth/passkey/generate-register-options", { body: { challenge: "abc" } }],
    ["/auth/passkey/verify-registration", { body: {} }],
    [
      "/auth/providers/github/sign-in",
      { body: { url: "https://github.com/login/oauth/authorize?state=1" } },
    ],
    [
      "/auth/providers/google/sign-in",
      { body: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=1" } },
    ],
    ["/auth/waitlist", { status: 202, body: { received: true } }],
  ]);
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    calls.push({
      path,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    });
    const reply = await replies.get(path);
    if (reply === undefined || reply === "offline") {
      throw new TypeError("Failed to fetch");
    }
    return Response.json(reply.body, { status: "status" in reply ? reply.status : 200 });
  });
  vi.spyOn(window.location, "assign").mockImplementation((url) => {
    left.push(String(url));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** What the page sent to a route, in order. */
const sentTo = (path: string): Array<unknown> =>
  calls.filter((call) => call.path === path).map((call) => call.body);

const button = (name: string | RegExp): HTMLElement => screen.getByRole("button", { name });
const alert = async (): Promise<string | null> => (await screen.findByRole("alert")).textContent;

/** Cloudflare lets the browser pass, with a token. */
async function pass(token = "token-1"): Promise<void> {
  await waitFor(() => turnstile.options());
  act(() => turnstile.options().callback(token));
}

async function openSignIn(search = ""): Promise<void> {
  window.history.replaceState(null, "", `/sign-in${search}`);
  render(<SignIn />);
  await waitFor(() => expect(document.querySelector("[data-providers][aria-busy]")).toBeNull());
}

/** Opens the page and asks for a code at an address. */
async function askForCode(search = ""): Promise<void> {
  await openSignIn(search);
  await pass();
  await userEvent.click(button("Email me a code instead"));
  await userEvent.type(screen.getByLabelText("Email address"), "ada@example.test");
  await userEvent.click(button("Send the code"));
}

/** Types a code and sends it. */
async function typeCode(code = "123456"): Promise<void> {
  const field = await screen.findByLabelText("Code");
  await userEvent.clear(field);
  await userEvent.type(field, `${code}{Enter}`);
}

describe("the ways to sign in", () => {
  test("are GitHub, Google, a passkey, then a code, none held up by Turnstile", async () => {
    await openSignIn();
    const ways = screen.getAllByRole("button");
    expect(ways.map((way) => way.textContent)).toEqual([
      "Continue with GitHub",
      "Continue with Google",
      "Sign in with a passkey",
      "Email me a code instead",
    ]);
    expect(screen.getByText("Checking this browser in the background…")).toBeTruthy();
    for (const way of ways) {
      expect(way.getAttribute("aria-disabled")).not.toBe("true");
      expect(way.hasAttribute("disabled")).toBe(false);
    }
  });

  test("show no provider the API says is off", async () => {
    replies.set("/auth/providers", { body: { providers: [{ id: "google", name: "Google" }] } });
    await openSignIn();
    expect(button("Continue with Google")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue with GitHub" })).toBeNull();
    cleanup();
    replies.set("/auth/providers", { body: { providers: [] } });
    await openSignIn();
    expect(screen.getAllByRole("button").map((way) => way.textContent)).toEqual([
      "Sign in with a passkey",
      "Email me a code instead",
    ]);
    expect(screen.queryByText("already have an account")).toBeNull();
  });

  test("say so when the providers could not be read, and leave the others", async () => {
    replies.set("/auth/providers", "offline");
    await openSignIn();
    expect(screen.getByText(/GitHub and Google could not be loaded/)).toBeTruthy();
    expect(button("Sign in with a passkey")).toBeTruthy();
  });
});

describe("a sign-in with a provider", () => {
  test("goes to the provider before Turnstile is done, and comes back to the page that asked", async () => {
    localStorage.setItem("batzar-passkey-offered", "yes");
    await openSignIn("?next=%2Fclaim%3Fattempt%3Dclk_1");
    await userEvent.click(button("Continue with GitHub"));
    await waitFor(() => expect(left).toEqual(["https://github.com/login/oauth/authorize?state=1"]));
    expect(sentTo("/auth/providers/github/sign-in")).toEqual([
      { return_to: "/claim?attempt=clk_1" },
    ]);
  });

  test("comes back by way of the passkey offer the first time", async () => {
    await openSignIn("?next=%2Fclaim%3Fattempt%3Dclk_1");
    await userEvent.click(button("Continue with Google"));
    await waitFor(() => expect(left).toHaveLength(1));
    expect(sentTo("/auth/providers/google/sign-in")).toEqual([
      { return_to: "/sign-in/passkey?next=%2Fclaim%3Fattempt%3Dclk_1" },
    ]);
  });

  test("comes back straight to an address too long to pass by the passkey offer", async () => {
    const next = `/claim?state=${"%2F".repeat(2000)}`;
    await openSignIn(`?next=${encodeURIComponent(next)}`);
    await userEvent.click(button("Continue with GitHub"));
    await waitFor(() => expect(left).toHaveLength(1));
    expect(sentTo("/auth/providers/github/sign-in")).toEqual([{ return_to: next }]);
  });

  test("is refused when the API does not offer the provider, which then leaves the page", async () => {
    replies.set("/auth/providers/github/sign-in", refusal(404, "provider_not_offered"));
    await openSignIn();
    await userEvent.click(button("Continue with GitHub"));
    expect(await alert()).toBe(
      "Batzar does not offer sign-in with GitHub right now. Choose another way.",
    );
    expect(screen.queryByRole("button", { name: "Continue with GitHub" })).toBeNull();
    expect(left).toEqual([]);
  });

  test("says when it could not start", async () => {
    replies.set("/auth/providers/github/sign-in", refusal(500, "internal_error"));
    await openSignIn();
    await userEvent.click(button("Continue with GitHub"));
    expect(await alert()).toBe(
      "The sign-in with GitHub could not start. Try again, or choose another way.",
    );
    replies.set("/auth/providers/github/sign-in", { body: { url: "javascript:alert(1)" } });
    await userEvent.click(button("Continue with GitHub"));
    expect(await alert()).toContain("could not start");
    expect(left).toEqual([]);
  });

  test.each([
    ["sign_in_cancelled", "The sign-in was cancelled. Try again, or choose another way."],
    [
      "email_not_verified",
      "This account gives Batzar no verified email address. Verify your address with GitHub or Google, or sign in another way.",
    ],
    [
      "sign_in_expired",
      "This sign-in expired, or was started in another browser. Start again from here.",
    ],
    ["sign_in_failed", "The sign-in did not go through. Try again, or choose another way."],
    ["<b>", "The sign-in did not go through. Try again, or choose another way."],
  ])("says what went wrong when it comes back with %s", async (code, message) => {
    await openSignIn(`?error=${encodeURIComponent(code)}`);
    expect(await alert()).toBe(message);
    expect(window.location.search).toBe("");
  });

  test("that failed at the provider leaves the person on their way to the page that asked", async () => {
    await openSignIn("?next=%2Fclaim%3Fattempt%3Dclk_1");
    await userEvent.click(button("Continue with GitHub"));
    await waitFor(() => expect(left).toHaveLength(1));
    cleanup();
    await openSignIn("?error=sign_in_cancelled");
    expect(window.location.search).toBe("?next=%2Fclaim%3Fattempt%3Dclk_1");
    await userEvent.click(button("Sign in with a passkey"));
    await waitFor(() => expect(left.at(-1)).toBe("/claim?attempt=clk_1"));
  });
});

describe("a sign-in with a passkey", () => {
  test("leads to the Owner's home before Turnstile is done, with no passkey offered", async () => {
    const response = { id: "credential", authenticatorAttachment: "platform" };
    webauthn.prompt = () => Promise.resolve(response);
    await openSignIn();
    await userEvent.click(button("Sign in with a passkey"));
    await waitFor(() => expect(left).toEqual(["/home"]));
    expect(sentTo("/auth/passkey/verify")).toEqual([{ response }]);
    expect(localStorage.getItem("batzar-passkey-offered")).toBe("yes");
  });

  test("of a phone leaves this device a passkey to offer", async () => {
    webauthn.prompt = () =>
      Promise.resolve({ id: "credential", authenticatorAttachment: "cross-platform" });
    await openSignIn();
    await userEvent.click(button("Sign in with a passkey"));
    await waitFor(() => expect(left).toEqual(["/home"]));
    expect(localStorage.getItem("batzar-passkey-offered")).toBeNull();
  });

  test.each([
    [
      "/auth/passkey/options",
      refusal(429, "rate_limited"),
      "Too many passkey sign-ins were started from your network. Wait a minute, then try again.",
    ],
    [
      "/auth/passkey/verify",
      refusal(401, "passkey_not_found"),
      "This passkey belongs to no account. Sign in another way, then add a passkey on this device.",
    ],
    [
      "/auth/passkey/verify",
      refusal(401, "passkey_refused"),
      "This passkey could not be verified. Try again, or sign in another way.",
    ],
    ["/auth/passkey/options", "offline", "The network failed. Check the connection."],
  ] as Array<[string, Reply, string]>)("is refused by %s", async (path, reply, message) => {
    replies.set(path, reply);
    await openSignIn();
    await userEvent.click(button("Sign in with a passkey"));
    expect(await alert()).toBe(message);
    expect(left).toEqual([]);
  });

  test("says when the prompt was closed, or the browser has no passkeys", async () => {
    webauthn.prompt = () => Promise.reject(new DOMException("Closed", "NotAllowedError"));
    await openSignIn();
    await userEvent.click(button("Sign in with a passkey"));
    expect(await alert()).toBe("The passkey prompt was closed or timed out.");
    webauthn.supported = false;
    await userEvent.click(button("Sign in with a passkey"));
    await waitFor(async () =>
      expect(await alert()).toBe("This browser cannot use passkeys. Sign in another way."),
    );
  });
});

describe("a sign-in with an emailed code", () => {
  test("works from the keyboard alone, and offers a passkey the first time", async () => {
    await openSignIn();
    await pass();
    button("Email me a code instead").focus();
    await userEvent.keyboard("{Enter}");
    const email = screen.getByLabelText("Email address");
    expect(document.activeElement).toBe(email);
    await userEvent.keyboard("ada@example.test{Enter}");
    const code = await screen.findByLabelText("Code");
    expect(document.activeElement).toBe(code);
    expect(screen.getByText("ada@example.test")).toBeTruthy();
    await userEvent.keyboard("123 456{Enter}");
    await waitFor(() => expect(left).toEqual(["/sign-in/passkey"]));
    expect(sentTo("/auth/code")).toEqual([
      { email: "ada@example.test", turnstile_token: "token-1" },
    ]);
    expect(sentTo("/auth/code/verify")).toEqual([{ email: "ada@example.test", code: "123456" }]);
  });

  test("goes straight to the Owner's page once this browser was offered a passkey", async () => {
    localStorage.setItem("batzar-passkey-offered", "yes");
    await askForCode("?next=%2Finbox");
    await typeCode();
    await waitFor(() => expect(left).toEqual(["/inbox"]));
  });

  test("goes straight to the Owner's home in a browser without passkeys", async () => {
    webauthn.supported = false;
    await askForCode();
    await typeCode();
    await waitFor(() => expect(left).toEqual(["/home"]));
  });

  test("waits for Turnstile, then sends the code by itself", async () => {
    await openSignIn();
    await userEvent.click(button("Email me a code instead"));
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.test{Enter}");
    expect(button("Sending once the check passes…").getAttribute("aria-disabled")).toBe("true");
    expect(sentTo("/auth/code")).toEqual([]);
    await pass("late");
    expect(await screen.findByLabelText("Code")).toBeTruthy();
    expect(sentTo("/auth/code")).toEqual([{ email: "ada@example.test", turnstile_token: "late" }]);
  });

  test("left while it waits for Turnstile, sends nothing and frees the other ways", async () => {
    await openSignIn();
    await userEvent.click(button("Email me a code instead"));
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.test{Enter}");
    await userEvent.click(button("All the ways to sign in"));
    await pass();
    expect(document.activeElement).toBe(button("Email me a code instead"));
    expect(sentTo("/auth/code")).toEqual([]);
    await userEvent.click(button("Sign in with a passkey"));
    await waitFor(() => expect(left).toEqual(["/home"]));
  });

  test("left while the API sends it, stays left", async () => {
    const answers: Array<(reply: { body: unknown }) => void> = [];
    replies.set(
      "/auth/code",
      new Promise((resolve) => {
        answers.push(resolve);
      }),
    );
    await askForCode();
    await userEvent.click(button("All the ways to sign in"));
    await act(async () => {
      answers[0]?.({ body: { sent: true, expires_in: 300 } });
      await Promise.resolve();
    });
    expect(screen.queryByLabelText("Code")).toBeNull();
    expect(button("Continue with GitHub")).toBeTruthy();
  });

  test.each([
    ["accepts", { body: { signed_in: true } }],
    ["refuses", { status: 400, body: { code: "invalid_code", message: "No." } }],
  ])("left while the API %s it, stays left", async (_verdict, reply) => {
    const answers: Array<(reply: { status?: number; body: unknown }) => void> = [];
    replies.set(
      "/auth/code/verify",
      new Promise((resolve) => {
        answers.push(resolve);
      }),
    );
    await askForCode();
    await typeCode();
    await userEvent.click(button("All the ways to sign in"));
    await act(async () => {
      answers[0]?.(reply);
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(left).toEqual([]);
  });

  test("puts an address with no account on the Waitlist", async () => {
    replies.set("/auth/code/verify", refusal(403, "waitlisted"));
    await askForCode();
    await typeCode();
    await waitFor(() => expect(left).toEqual(["/waitlist/joined"]));
  });

  test.each([
    [
      "challenge_failed",
      403,
      "The check that you are a person failed or expired. Try again, or sign in another way.",
    ],
    [
      "rate_limited",
      429,
      "Too many codes were asked for this address or from your network. Wait a minute, then ask again. The last code sent still works for 5 minutes.",
    ],
    [
      "codes_paused",
      503,
      "Codes are paused: too many were sent in the last 24 hours. Sign in another way, or try again in an hour.",
    ],
    [
      "codes_unavailable",
      503,
      "Codes cannot be sent right now. Try again in a minute, or sign in another way.",
    ],
    ["code_not_sent", 502, "The code could not be sent. Try again in a moment."],
    ["invalid_request", 400, "This email address was not accepted. Check it, then try again."],
    ["new_refusal", 418, "The API says new_refusal. The API's hint."],
  ])(
    "is not sent when the API answers %s, and may be asked for again",
    async (code, status, message) => {
      replies.set("/auth/code", refusal(status, code));
      await askForCode();
      expect(await alert()).toBe(message);
      // The token was spent: the next request waits for another.
      replies.set("/auth/code", { body: { sent: true, expires_in: 300 } });
      await userEvent.click(button("Send the code"));
      expect(turnstile.resets).toBe(1);
      await pass("token-2");
      expect(await screen.findByLabelText("Code")).toBeTruthy();
      expect(sentTo("/auth/code").at(-1)).toEqual({
        email: "ada@example.test",
        turnstile_token: "token-2",
      });
    },
  );

  test.each([
    [
      "invalid_code",
      400,
      "This code is wrong, or was used already. Check the last email from Batzar, then try again.",
    ],
    [
      "too_many_attempts",
      400,
      "This code was tried too many times and no longer works. Ask for a new one.",
    ],
    [
      "too_many_attempts",
      429,
      "Too many wrong codes were entered for this address in the last hour. Wait an hour, or sign in another way.",
    ],
    ["internal_error", 500, "The API says internal_error. The API's hint."],
  ])("is refused when the API answers %s (%i)", async (code, status, message) => {
    replies.set("/auth/code/verify", refusal(status, code));
    await askForCode();
    await typeCode("000000");
    expect(await alert()).toBe(message);
    // What is typed next replaces the code refused.
    await userEvent.keyboard("654321");
    expect(screen.getByLabelText<HTMLInputElement>("Code").value).toBe("654321");
    expect(left).toEqual([]);
  });

  test("says that a code has expired, once its 5 minutes are over", async () => {
    replies.set("/auth/code/verify", refusal(400, "invalid_code"));
    await askForCode();
    await screen.findByLabelText("Code");
    const sent = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(sent + 5 * 60_000);
    await typeCode();
    expect(await alert()).toBe("This code has expired. Ask for a new one.");
  });

  test("sends another code from the same step, with a new token", async () => {
    await askForCode();
    await screen.findByLabelText("Code");
    await userEvent.click(button("Send a new code"));
    await pass("token-2");
    expect((await screen.findByText(/A new code is on its way/)).getAttribute("role")).toBe(
      "status",
    );
    expect(sentTo("/auth/code")).toHaveLength(2);
    await userEvent.click(button("Use another address"));
    expect(screen.getByLabelText<HTMLInputElement>("Email address").value).toBe("ada@example.test");
  });
});

describe("Turnstile", () => {
  test("that fails holds up the code alone, and runs again when asked", async () => {
    await openSignIn();
    await waitFor(() => turnstile.options());
    act(() => turnstile.options()["error-callback"]());
    expect(screen.getByRole("status").textContent).toContain("Only the emailed code needs it.");
    expect(button("Continue with GitHub").getAttribute("aria-disabled")).not.toBe("true");
    await userEvent.click(button("Email me a code instead"));
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.test{Enter}");
    act(() => turnstile.options()["error-callback"]());
    expect(await alert()).toBe(
      "The check that you are a person failed. Try again, or sign in another way.",
    );
    await userEvent.click(button("Send the code"));
    await pass();
    expect(await screen.findByLabelText("Code")).toBeTruthy();
  });

  test("that cannot load, or has no key, says so to whoever asks for a code", async () => {
    turnstile.loads = false;
    await openSignIn();
    await userEvent.click(button("Email me a code instead"));
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.test{Enter}");
    expect(await alert()).toBe(
      "The check that you are a person could not load. Try again, or sign in another way.",
    );
    replies.set("/auth/code/options", "offline");
    await userEvent.click(button("Send the code"));
    await waitFor(async () =>
      expect(await alert()).toBe(
        "Batzar could not be reached. Check the connection, then try again.",
      ),
    );
    replies.set("/auth/code/options", refusal(503, "codes_unavailable"));
    await userEvent.click(button("Send the code"));
    await waitFor(async () =>
      expect(await alert()).toBe("Codes cannot be sent right now. Sign in another way."),
    );
  });

  test("that wants an interaction says where, and a token that expires is not used", async () => {
    await openSignIn();
    await pass("old");
    act(() => turnstile.options()["expired-callback"]());
    act(() => turnstile.options()["before-interactive-callback"]());
    expect(screen.getByRole("status").textContent).toBe(
      "Confirm below that you are a person. Only the emailed code waits for it.",
    );
    act(() => turnstile.options()["after-interactive-callback"]());
    await pass("fresh");
    await userEvent.click(button("Email me a code instead"));
    await userEvent.type(screen.getByLabelText("Email address"), "ada@example.test{Enter}");
    await screen.findByLabelText("Code");
    expect(sentTo("/auth/code")).toEqual([{ email: "ada@example.test", turnstile_token: "fresh" }]);
  });
});

describe("the passkey offer", () => {
  test("adds a passkey on this device, then leads where the Owner was going", async () => {
    render(<PasskeyOffer next="/claim?attempt=clk_1" />);
    expect(localStorage.getItem("batzar-passkey-offered")).toBe("yes");
    await userEvent.click(button("Create a passkey"));
    await waitFor(() => expect(left).toEqual(["/claim?attempt=clk_1"]));
    expect(sentTo("/auth/passkey/verify-registration")).toHaveLength(1);
  });

  test("may be declined, or fail, without holding the Owner back", async () => {
    webauthn.prompt = () => Promise.reject(new DOMException("Held", "InvalidStateError"));
    render(<PasskeyOffer next="/home" />);
    expect(screen.getByRole("link", { name: "Not now" }).getAttribute("href")).toBe("/home");
    await userEvent.click(button("Create a passkey"));
    expect(await alert()).toBe("This device already holds a passkey for this account.");
    expect(screen.getByRole("link", { name: "Not now" })).toBeTruthy();
  });
});

/** Opens the form of the Waitlist and fills it in. */
async function fill(note = "Two agents on one repository"): Promise<void> {
  render(<JoinWaitlist />);
  await userEvent.type(screen.getByLabelText("Email address"), "ada@example.test");
  await userEvent.type(screen.getByLabelText("What would you use Batzar for?"), note);
}

describe("joining the Waitlist", () => {
  test("sends the address and the note once Turnstile passes, and lands on the Waitlist page", async () => {
    await fill();
    await waitFor(() => expect(turnstile.options().action).toBe("waitlist"));
    await userEvent.click(button("Join the Waitlist"));
    expect(button("Joining once the check passes…")).toBeTruthy();
    expect(sentTo("/auth/waitlist")).toEqual([]);
    await pass();
    await waitFor(() => expect(left).toEqual(["/waitlist/joined"]));
    expect(sentTo("/auth/waitlist")).toEqual([
      {
        email: "ada@example.test",
        note: "Two agents on one repository",
        turnstile_token: "token-1",
      },
    ]);
  });

  test("asks for a note that says something", async () => {
    await fill("   ");
    await userEvent.click(button("Join the Waitlist"));
    expect(await alert()).toBe("Say in a few words what you would use Batzar for.");
    expect(sentTo("/auth/waitlist")).toEqual([]);
  });

  test.each([
    ["challenge_failed", 403, "The check that you are a person failed or expired. Try again."],
    [
      "rate_limited",
      429,
      "Too many requests were made for this address or from your network. Wait a minute, then try again.",
    ],
    [
      "waitlist_unavailable",
      503,
      "The Waitlist cannot take your address right now. Try again in a minute.",
    ],
    ["invalid_request", 400, "This email address was not accepted. Check it, then try again."],
  ])(
    "says why when the API answers %s, and keeps what was typed",
    async (code, status, message) => {
      replies.set("/auth/waitlist", refusal(status, code));
      await fill();
      await pass();
      await userEvent.click(button("Join the Waitlist"));
      expect(await alert()).toBe(message);
      expect(screen.getByLabelText<HTMLInputElement>("Email address").value).toBe(
        "ada@example.test",
      );
      expect(left).toEqual([]);
    },
  );

  test("says when Turnstile gave no token", async () => {
    await fill();
    await waitFor(() => turnstile.options());
    await userEvent.click(button("Join the Waitlist"));
    act(() => turnstile.options()["error-callback"]());
    expect(await alert()).toBe("The check that you are a person failed. Try again.");
  });
});
