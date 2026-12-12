import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import type { InboxEmailSettings } from "../auth/account.ts";
import { BusyButton } from "@/components/batzar/busy-button";
import { SettingsSection } from "@/components/batzar/settings-section";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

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

  const choices = [
    ...settings.delays.map((delay) => ({
      value: String(delay),
      label: `${delayName(delay)} after the first item that waits`,
    })),
    { value: "off", label: "Never" },
  ];

  return (
    <div data-island="inbox-email">
      <SettingsSection
        title="Inbox email"
        description={
          <p>
            When items await you in your <a href="/inbox">Inbox</a>, an email says how many, of
            which kinds and in which Projects, at most once a day. It carries nothing written in the
            Projects.
          </p>
        }
      >
        <form onSubmit={save}>
          <Field>
            <FieldLabel htmlFor="inbox-email-delay">Email me</FieldLabel>
            <div className="flex flex-wrap gap-2">
              <Select
                name="delay"
                defaultValue={settings.enabled ? String(settings.delay_minutes) : "off"}
                items={choices}
              >
                <SelectTrigger id="inbox-email-delay" className="min-w-0 flex-1 basis-64">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {choices.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <BusyButton type="submit" busy={busy}>
                Save
              </BusyButton>
            </div>
          </Field>
          {error === undefined ? null : <FieldError className="mt-4">{error}</FieldError>}
        </form>
      </SettingsSection>
    </div>
  );
}
