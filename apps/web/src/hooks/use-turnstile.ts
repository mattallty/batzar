import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "../auth/client.ts";
import type { CheckFailure } from "../auth/refusals.ts";
import { loadTurnstile } from "../auth/turnstile.ts";
import type { TurnstileWidget } from "../auth/turnstile.ts";

/** The Turnstile site key in the answer of `/auth/code/options`. */
function siteKeyOf(body: unknown): string | undefined {
  return typeof body === "object" &&
    body !== null &&
    "turnstile_site_key" in body &&
    typeof body.turnstile_site_key === "string"
    ? body.turnstile_site_key
    : undefined;
}

/** Where the check stands: `interactive` while Cloudflare asks the person to act. */
export type Check = "checking" | "interactive" | "passed" | CheckFailure;

/** A token for one request, or why there is none: `left` when the person gave up waiting. */
export type Taken = { token: string } | { why: CheckFailure | "left" };

export interface Turnstile {
  /** Where the widget shows itself, only when Cloudflare wants an interaction. */
  container: RefObject<HTMLDivElement | null>;
  check: Check;
  /**
   * A token for one request. Waits for the check in progress, and starts another when the last
   * token was used or the last check failed.
   */
  take: () => Promise<Taken>;
  /** Gives up the wait of `take`, if any. */
  leave: () => void;
}

/**
 * Runs Turnstile in the background from the moment the page opens, so that a token is usually
 * ready when the person sends the form, and holds up nothing else. `action` is the form's, which
 * the API checks with the token.
 */
export function useTurnstile(action: "sign-in-code" | "waitlist"): Turnstile {
  const container = useRef<HTMLDivElement>(null);
  const [check, setCheck] = useState<Check>("checking");
  // `idle` when no check runs: its token was used, or it failed.
  const state = useRef<{
    widget?: { turnstile: TurnstileWidget; id: string };
    token?: string | undefined;
    idle: boolean;
    waiting?: ((taken: Taken) => void) | undefined;
    gone: boolean;
  }>({ idle: true, gone: false });

  const settle = useCallback((taken: Taken): void => {
    const { waiting } = state.current;
    state.current.waiting = undefined;
    waiting?.(taken);
  }, []);

  const fail = useCallback(
    (why: CheckFailure): void => {
      state.current.token = undefined;
      state.current.idle = true;
      setCheck(why);
      settle({ why });
    },
    [settle],
  );

  const start = useCallback(async (): Promise<void> => {
    const now = state.current;
    now.idle = false;
    if (now.widget !== undefined) {
      now.widget.turnstile.reset(now.widget.id);
      return;
    }
    const options = await call("/auth/code/options");
    const sitekey = options.ok ? siteKeyOf(options.body) : undefined;
    if (sitekey === undefined) {
      fail(!options.ok && options.code === undefined ? "not_loaded" : "not_offered");
      return;
    }
    let turnstile: TurnstileWidget;
    try {
      turnstile = await loadTurnstile();
    } catch {
      fail("not_loaded");
      return;
    }
    if (now.gone || container.current === null) {
      return;
    }
    const id = turnstile.render(container.current, {
      sitekey,
      action,
      appearance: "interaction-only",
      callback: (token) => {
        setCheck("passed");
        if (now.waiting === undefined) {
          now.token = token;
          now.idle = false;
        } else {
          now.idle = true;
          settle({ token });
        }
      },
      // The widget makes a new token by itself.
      "expired-callback": () => {
        now.token = undefined;
        setCheck("checking");
      },
      "error-callback": () => fail("failed"),
      "before-interactive-callback": () => setCheck("interactive"),
      "after-interactive-callback": () => setCheck("checking"),
    });
    now.widget = { turnstile, id };
  }, [action, fail, settle]);

  useEffect(() => {
    const now: typeof state.current = { idle: true, gone: false };
    state.current = now;
    void (async () => {
      await start();
    })();
    return () => {
      now.gone = true;
      now.widget?.turnstile.remove(now.widget.id);
    };
  }, [start]);

  const take = useCallback((): Promise<Taken> => {
    const now = state.current;
    const { token } = now;
    if (token !== undefined) {
      // A token serves once.
      now.token = undefined;
      now.idle = true;
      return Promise.resolve({ token });
    }
    return new Promise((resolve) => {
      now.waiting = resolve;
      if (now.idle) {
        setCheck("checking");
        void start();
      }
    });
  }, [start]);

  const leave = useCallback((): void => settle({ why: "left" }), [settle]);

  return { container, check, take, leave };
}
