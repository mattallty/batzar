import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import type { InboxEmailSettings } from "../auth/account.ts";

/** A delay in minutes, as the page names it. */
function delayName(minutes: number): string {
  if (minutes % 60 !== 0) {
    return `${String(minutes)} minutes`;
  }
  const hours = minutes / 60;
  return hours === 1 ? "1 hour" : hours === 24 ? "1 day" : `${String(hours)} hours`;
}

/**
 * The Owner's Inbox email (#103): whether they are emailed when items await them in their Inbox,
 * and how long after the first one. Saving reloads the page, which reads the settings again.
 */
export function InboxEmail({ settings }: { settings: InboxEmailSettings }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  function save(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const choice = String(form.get("delay") ?? "");
    setBusy(true);
    setError(undefined);
    void call("/auth/account/inbox-email", {
      enabled: choice !== "off",
      delay_minutes: choice === "off" ? settings.delay_minutes : Number(choice),
    }).then((saved) => {
      if (saved.ok) {
        window.location.reload();
        return;
      }
      setError(saved.message);
      setBusy(false);
    });
  }

  return (
    <section data-island="inbox-email">
      <h2>Inbox email</h2>
      <p>
        When items await you in your <a href="/inbox">Inbox</a>, an email says how many, of which
        kinds and in which Projects, at most once a day. It carries nothing written in the Projects.
      </p>
      <form onSubmit={save}>
        <label>
          Email me
          <select
            name="delay"
            defaultValue={settings.enabled ? String(settings.delay_minutes) : "off"}
          >
            {settings.delays.map((delay) => (
              <option key={delay} value={String(delay)}>
                {`${delayName(delay)} after the first item that waits`}
              </option>
            ))}
            <option value="off">Never</option>
          </select>
        </label>
        <button type="submit" disabled={busy}>
          Save
        </button>
      </form>
      {error === undefined ? null : <p role="alert">{error}</p>}
    </section>
  );
}
