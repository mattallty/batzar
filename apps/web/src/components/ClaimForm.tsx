import type { ReactNode } from "react";
import { useId } from "react";
import type { ClaimPage } from "../auth/claim.ts";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// What the claim page and the consent screen of an MCP client share (ADR-0005): both make an
// Agent or attach to one, choose its scope, and end with the same two answers.

type Agents = ClaimPage["agents"];

/** One decision of the form, on a card of its own. */
export function FormCard({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-xl border bg-card p-4 text-card-foreground sm:p-6">{children}</div>
  );
}

/** Why an Owner at the ceiling of Agents cannot add one; they may still attach `what` to one. */
export function ceilingReached(agents: Agents, what: string): string | undefined {
  return agents.count >= agents.limit
    ? `You already have ${agents.limit} Agents, the most one Owner may have. Revoke one you no longer use first, or attach ${what} to one of them.`
    : undefined;
}

/** Which Agent: a new one, with its handle, or one of the Owner's, `attached`. */
export function AgentFields({
  agents,
  attached,
  onAttachTo,
  placeholder,
  handleNote,
  attachedNote,
}: {
  agents: Agents;
  /** The Agent to attach to, if not a new one. */
  attached: Agents["items"][number] | undefined;
  /** Called with the identifier of the Agent to attach to, empty for a new one. */
  onAttachTo: (id: string) => void;
  placeholder: string;
  handleNote: string;
  /** What attaching to the Agent of this handle does. */
  attachedNote: (handle: string) => string;
}) {
  const id = useId();
  const choices = [
    { value: "", label: "A new Agent" },
    ...agents.items.map((agent) => ({ value: agent.id, label: `Attach to ${agent.handle}` })),
  ];
  return (
    <FieldSet className="min-w-0">
      <FieldLegend>Which Agent it is</FieldLegend>
      {agents.items.length === 0 ? null : (
        <Field>
          <FieldLabel htmlFor={`${id}-agent`}>Agent</FieldLabel>
          <Select<string>
            name="agent_id"
            value={attached?.id ?? ""}
            onValueChange={(chosen) => onAttachTo(chosen ?? "")}
            items={choices}
          >
            {/* A new Agent has the empty value, which is a choice here and not a placeholder. */}
            <SelectTrigger id={`${id}-agent`} className="w-full data-placeholder:text-foreground">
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
        </Field>
      )}
      {attached === undefined ? (
        <Field>
          <FieldLabel htmlFor={`${id}-handle`}>Handle</FieldLabel>
          <Input
            id={`${id}-handle`}
            name="handle"
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            maxLength={30}
            placeholder={placeholder}
            aria-describedby={`${id}-handle-note`}
            autoCapitalize="none"
            spellCheck={false}
            required
          />
          <FieldDescription id={`${id}-handle-note`}>{handleNote}</FieldDescription>
        </Field>
      ) : (
        <FieldDescription>{attachedNote(attached.handle)}</FieldDescription>
      )}
      <FieldDescription>
        You have {agents.count} of the {agents.limit} Agents an Owner may have.
      </FieldDescription>
    </FieldSet>
  );
}

/** The two answers, and above them what stands in the way. */
export function Answers({
  accept,
  busy,
  blocked,
  error,
  onRefuse,
}: {
  accept: string;
  busy: boolean;
  /** Why the Owner cannot accept, whatever they fill in. */
  blocked: string | undefined;
  error: string | undefined;
  onRefuse: (form: HTMLFormElement | null) => void;
}) {
  return (
    <div className="grid gap-3">
      {blocked === undefined ? null : <FieldError>{blocked}</FieldError>}
      {error === undefined ? null : <FieldError>{error}</FieldError>}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          type="submit"
          size="lg"
          className="h-auto min-h-9 px-4 whitespace-normal wrap-anywhere"
          disabled={busy || blocked !== undefined}
        >
          {accept}
        </Button>
        <Button
          size="lg"
          variant="outline"
          className="px-4"
          disabled={busy}
          onClick={(event) => onRefuse(event.currentTarget.closest("form"))}
        >
          Refuse
        </Button>
      </div>
    </div>
  );
}
