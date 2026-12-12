import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
import type { FormEvent } from "react";
import { useState } from "react";
import type { LinkedProvider } from "../auth/account.ts";
import { call, ceremonyFailure, change, hasChallenge } from "../auth/client.ts";
import type { AccountSession } from "../auth/session.ts";
import { ActionDialog, outcomeOf } from "@/components/batzar/action-dialog";
import { BusyButton } from "@/components/batzar/busy-button";
import { SettingsSection } from "@/components/batzar/settings-section";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

/** The section of the page that a refusal belongs to. */
type Place = "profile" | "passkeys";

function day(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

/** Field value of a submitted form. */
function field(event: FormEvent<HTMLFormElement>, name: string): string {
  return String(new FormData(event.currentTarget).get(name) ?? "").trim();
}

/** What a passkey is called, or what stands for an empty name. */
function passkeyName(name: string | null): string {
  return name === null || name === "" ? "the passkey with no name" : name;
}

function SignInAgain({ what }: { what: string }) {
  return (
    <p>
      {what} a sign-in from the last 10 minutes. <a href="/sign-in?next=/account">Sign in again</a>{" "}
      first.
    </p>
  );
}

/** The providers linked to the account, each with the button that unlinks it. */
function Providers({
  providers,
  email,
  busy,
}: {
  providers: Array<LinkedProvider> | undefined;
  email: string;
  busy: boolean;
}) {
  if (providers === undefined) {
    return (
      <p className="text-sm text-muted-foreground">
        Your linked providers could not be read just now. Reload the page in a moment.
      </p>
    );
  }
  if (providers.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No provider is linked. To link one, choose it the next time you sign in, with a GitHub or
        Google account whose verified address is <span className="wrap-anywhere">{email}</span>.
      </p>
    );
  }
  return (
    <ul className="divide-y">
      {providers.map((provider) => (
        <li
          key={provider.id}
          data-provider={provider.id}
          className="flex items-center justify-between gap-4 py-3 text-sm first:pt-0 last:pb-0"
        >
          <div>
            <p className="font-medium">{provider.name}</p>
            <p className="text-xs text-muted-foreground">Linked {day(provider.linked_at)}.</p>
          </div>
          <ActionDialog
            trigger={{
              children: "Unlink",
              variant: "destructive",
              size: "default",
              disabled: busy,
              "aria-label": `Unlink ${provider.name}`,
            }}
            title={`Unlink ${provider.name}?`}
            description={`Batzar forgets your ${provider.name} account. Signing in with ${provider.name} and the same address links it again.`}
            submit={`Unlink ${provider.name}`}
            destructive
            onSubmit={() =>
              outcomeOf(
                change(`/auth/account/providers/${encodeURIComponent(provider.id)}/unlink`, {}),
              )
            }
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * The signed-in Owner's account: name, personal Workspace, sign-out, passkeys, and the providers
 * linked to it, which the Owner unlinks (ADR-0032). Each change reloads the page, which reads the account again on the server.
 */
export function Account({
  session,
  providers,
}: {
  session: AccountSession;
  /** The providers linked to the account, or `undefined` when the API could not say. */
  providers: Array<LinkedProvider> | undefined;
}) {
  const { owner, passkeys } = session;
  const base = "/auth";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ at: Place; message: string } | undefined>();

  async function run(at: Place, task: () => Promise<string | undefined>): Promise<void> {
    setBusy(true);
    setError(undefined);
    const failure = await task();
    if (failure === undefined) {
      window.location.reload();
      return;
    }
    setError({ at, message: failure });
    setBusy(false);
  }

  function rename(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = field(event, "name");
    void run("profile", async () => {
      const renamed = await call(`${base}/update-user`, { name });
      return renamed.ok ? undefined : renamed.message;
    });
  }

  function addPasskey(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = field(event, "name");
    void run("passkeys", async () => {
      if (!browserSupportsWebAuthn()) {
        return "This browser cannot hold passkeys.";
      }
      const options = await call(`${base}/passkey/generate-register-options`);
      if (!options.ok) {
        return options.message;
      }
      if (!hasChallenge<PublicKeyCredentialCreationOptionsJSON>(options.body)) {
        return "The API sent no passkey challenge. Try again.";
      }
      let response;
      try {
        response = await startRegistration({ optionsJSON: options.body });
      } catch (error) {
        return ceremonyFailure(error);
      }
      const added = await call(`${base}/passkey/verify-registration`, { response, name });
      return added.ok ? undefined : added.message;
    });
  }

  function renamePasskey(id: string, event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = field(event, "name");
    void run("passkeys", async () => {
      const renamed = await call(`${base}/passkey/update-passkey`, { id, name });
      return renamed.ok ? undefined : renamed.message;
    });
  }

  function signOut(): void {
    setBusy(true);
    void call("/auth/sign-out", {}).then(() => window.location.assign("/sign-in"));
  }

  const refusal = (at: Place) =>
    error?.at === at ? <FieldError className="mt-4">{error.message}</FieldError> : null;

  return (
    <div data-island="account">
      <SettingsSection
        title="Profile"
        description={<p>Your name is shown to the Members of your Workspaces.</p>}
      >
        <form onSubmit={rename} className="grid gap-4">
          <Field>
            <FieldLabel htmlFor="owner-name">Name</FieldLabel>
            <div className="flex flex-wrap gap-2">
              <Input
                id="owner-name"
                name="name"
                defaultValue={owner.name}
                maxLength={100}
                autoComplete="name"
                className="min-w-40 flex-1"
              />
              <BusyButton type="submit" busy={busy}>
                Save the name
              </BusyButton>
            </div>
          </Field>
        </form>
        {refusal("profile")}
        <dl className="mt-5 grid gap-4 text-sm sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-muted-foreground">Email address</dt>
            <dd className="mt-0.5 wrap-anywhere">{owner.email}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">Personal Workspace</dt>
            <dd className="mt-0.5 wrap-anywhere">
              {session.personal_workspace === null
                ? "None"
                : `${session.personal_workspace.name} (${session.personal_workspace.slug})`}
            </dd>
          </div>
        </dl>
        <div className="mt-5 border-t pt-4">
          <BusyButton variant="outline" busy={busy} onClick={signOut}>
            Sign out
          </BusyButton>
        </div>
      </SettingsSection>

      <SettingsSection
        title="Passkeys"
        description={
          <>
            <p>
              Sign in with one touch. An email tells you each time a passkey is added or removed.
            </p>
            {session.recent_sign_in ? null : (
              <SignInAgain what="Adding or removing a passkey needs" />
            )}
          </>
        }
      >
        {passkeys.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No passkey yet. Add one to sign in with one touch on this device.
          </p>
        ) : (
          <ul className="divide-y">
            {passkeys.map((passkey) => (
              <li key={passkey.id} className="grid gap-2 py-4 first:pt-0">
                <div className="flex flex-wrap gap-2">
                  <form
                    onSubmit={(event) => renamePasskey(passkey.id, event)}
                    className="flex min-w-52 flex-1 gap-2"
                  >
                    <Input
                      name="name"
                      aria-label="Passkey name"
                      defaultValue={passkey.name ?? ""}
                      maxLength={100}
                    />
                    <BusyButton type="submit" variant="outline" busy={busy}>
                      Rename
                    </BusyButton>
                  </form>
                  <ActionDialog
                    trigger={{
                      children: "Remove",
                      variant: "destructive",
                      size: "default",
                      disabled: busy,
                      "aria-label": `Remove ${passkeyName(passkey.name)}`,
                    }}
                    title={`Remove ${passkeyName(passkey.name)}?`}
                    description="It stops signing you in at once. The device may still offer it until you delete it there too."
                    submit="Remove the passkey"
                    destructive
                    onSubmit={() =>
                      outcomeOf(change("/auth/passkey/delete-passkey", { id: passkey.id }))
                    }
                  />
                </div>
                <p className="text-xs text-muted-foreground">
                  Added {day(passkey.created_at)}.{" "}
                  {passkey.last_used_at === null
                    ? "Never used to sign in."
                    : `Last used ${day(passkey.last_used_at)}.`}
                </p>
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={addPasskey} className="mt-2 border-t pt-4 first:mt-4">
          <Field>
            <FieldLabel htmlFor="new-passkey">Name of the new passkey</FieldLabel>
            <div className="flex flex-wrap gap-2">
              <Input
                id="new-passkey"
                name="name"
                placeholder="Work laptop"
                maxLength={100}
                className="min-w-40 flex-1"
              />
              <BusyButton type="submit" busy={busy}>
                Add a passkey on this device
              </BusyButton>
            </div>
          </Field>
        </form>
        {refusal("passkeys")}
      </SettingsSection>

      <SettingsSection
        title="GitHub and Google"
        description={
          <>
            <p>
              The providers that sign you in. A code sent to {owner.email} always works, whatever
              you unlink.
            </p>
            {session.recent_sign_in || providers === undefined || providers.length === 0 ? null : (
              <SignInAgain what="Unlinking a provider needs" />
            )}
          </>
        }
      >
        <Providers providers={providers} email={owner.email} busy={busy} />
      </SettingsSection>
    </div>
  );
}
