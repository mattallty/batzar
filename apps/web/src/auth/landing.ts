import { browserSupportsWebAuthn } from "@simplewebauthn/browser";

/** Where a signed-in Owner goes: the page that sent them to sign in, by way of a passkey offer. */

/**
 * Where a signed-in Owner lands: the page of this site that sent them to sign in, such as the
 * claim page, named by `next`; otherwise their home, the guided start or the dashboard.
 */
export function signedInPage(
  location: Pick<Location, "search" | "origin"> = window.location,
): string {
  const next = new URLSearchParams(location.search).get("next");
  if (next !== null && URL.canParse(next, location.origin)) {
    const target = new URL(next, location.origin);
    // A path that starts with two slashes would lead to another site.
    if (target.origin === location.origin && !target.pathname.startsWith("//")) {
      return `${target.pathname}${target.search}`;
    }
  }
  return "/home";
}

/** The address of a page of the sign-in, which keeps where the Owner was going. */
export function keepingNext(path: string, next: string): string {
  return next === "/home" ? path : `${path}?next=${encodeURIComponent(next)}`;
}

/**
 * The longest `return_to` the API takes: the consent screen of an MCP client at its longest. Named
 * by the passkey offer, such an address is encoded once more and may not fit: the offer then waits
 * for another sign-in.
 */
const returnToLength = 8200;

// Where this browser keeps that its Owner was offered a passkey, or holds one.
const offeredKey = "batzar-passkey-offered";
// Where this tab keeps the page to go to while it is at a provider.
const nextKey = "batzar-sign-in-next";

/** Keeps that this browser needs no offer of a passkey any more. */
export function passkeyOffered(): void {
  try {
    localStorage.setItem(offeredKey, "yes");
  } catch {
    // Storage refused: the next sign-in offers a passkey again.
  }
}

function offersPasskey(): boolean {
  if (!browserSupportsWebAuthn()) {
    return false;
  }
  try {
    return localStorage.getItem(offeredKey) === null;
  } catch {
    return true;
  }
}

/**
 * Where the Owner goes after signing in with a provider or a code: on the first such sign-in of
 * this browser, a page that offers a passkey on this device, then the page they were going to
 * (ADR-0012).
 */
export function afterProviderOrCode(): string {
  const next = signedInPage();
  const offer = keepingNext("/sign-in/passkey", next);
  return offersPasskey() && offer.length <= returnToLength ? offer : next;
}

/** Keeps where the Owner was going while this tab is at a provider, in case it sends them back. */
export function leaveForProvider(): void {
  try {
    sessionStorage.setItem(nextKey, signedInPage());
  } catch {
    // Storage refused: a sign-in that fails at the provider then lands on the home page.
  }
}

/**
 * The error a provider's sign-in came back with, taken off the address, which gets back the page
 * the Owner was going to: another way of signing in then leads there, and a reload starts clean.
 */
export function takeProviderError(): string | undefined {
  const error = new URLSearchParams(window.location.search).get("error");
  if (error === null) {
    return undefined;
  }
  let next = signedInPage();
  try {
    next = sessionStorage.getItem(nextKey) ?? next;
  } catch {
    // Storage refused: the home page, or the one the address names.
  }
  window.history.replaceState(null, "", keepingNext("/sign-in", next));
  return error;
}
