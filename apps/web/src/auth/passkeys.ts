import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import { call } from "./client.ts";
import { passkeyOffered } from "./landing.ts";
import { passkeyRefusal } from "./refusals.ts";

/**
 * The two WebAuthn ceremonies of the website (ADR-0012): signing in with a passkey, and adding one
 * on this device. Each answers `undefined` once done, or the message of what stopped it.
 */

const noChallenge = "Batzar sent no passkey challenge. Try again.";

/** Whether a value has the `challenge` that WebAuthn options always carry. */
function hasChallenge<T extends { challenge: string }>(value: unknown): value is T {
  return (
    typeof value === "object" &&
    value !== null &&
    "challenge" in value &&
    typeof value.challenge === "string"
  );
}

/** The message to show when a WebAuthn ceremony fails in the browser. */
function ceremonyFailure(error: unknown): string {
  if (error instanceof Error && error.name === "NotAllowedError") {
    return "The passkey prompt was closed or timed out.";
  }
  if (error instanceof Error && error.name === "InvalidStateError") {
    return "This device already holds a passkey for this account.";
  }
  return "The passkey could not be used on this device.";
}

/** Signs in with a passkey of this browser, or of a phone near it. */
export async function signInWithPasskey(): Promise<string | undefined> {
  if (!browserSupportsWebAuthn()) {
    return "This browser cannot use passkeys. Sign in another way.";
  }
  const options = await call("/auth/passkey/options");
  if (!options.ok) {
    return passkeyRefusal(options);
  }
  if (!hasChallenge<PublicKeyCredentialRequestOptionsJSON>(options.body)) {
    return noChallenge;
  }
  let response;
  try {
    response = await startAuthentication({ optionsJSON: options.body });
  } catch (error) {
    return ceremonyFailure(error);
  }
  const verified = await call("/auth/passkey/verify", { response });
  if (!verified.ok) {
    return passkeyRefusal(verified);
  }
  // A phone or a security key leaves this device without a passkey of its own, still to offer.
  if (response.authenticatorAttachment === "platform") {
    passkeyOffered();
  }
  return undefined;
}

/** Adds a passkey on this device to the signed-in Owner's account, under `name` if not empty. */
export async function addPasskeyHere(name = ""): Promise<string | undefined> {
  if (!browserSupportsWebAuthn()) {
    return "This browser cannot hold passkeys.";
  }
  const options = await call("/auth/passkey/generate-register-options");
  if (!options.ok) {
    return options.message;
  }
  if (!hasChallenge<PublicKeyCredentialCreationOptionsJSON>(options.body)) {
    return noChallenge;
  }
  let response;
  try {
    response = await startRegistration({ optionsJSON: options.body });
  } catch (error) {
    return ceremonyFailure(error);
  }
  const added = await call("/auth/passkey/verify-registration", { response, name });
  return added.ok ? undefined : added.message;
}
