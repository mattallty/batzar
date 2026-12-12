import type { ReactNode } from "react";
import { useState } from "react";
import { MailIcon, UsersIcon } from "lucide-react";
import { call, change } from "../auth/client.ts";
import { shownTime } from "../auth/projects.ts";
import { limitFields } from "../auth/settings.ts";
import type { LimitName } from "../auth/settings.ts";
import { mayInvite, mayRename, removableMembers } from "../auth/workspaces.ts";
import type { ListedWorkspace, SentInvitation, WorkspacesPage } from "../auth/workspaces.ts";
import { ActionDialog, outcomeOf } from "@/components/batzar/action-dialog";
import type { Outcome } from "@/components/batzar/action-dialog";
import { BusyButton } from "@/components/batzar/busy-button";
import { EmptyState } from "@/components/batzar/empty-state";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** The pattern of a slug, as the Directory publishes it. */
const slugPattern = "[a-z0-9]+(-[a-z0-9]+)*";

/** The fields of a Workspace's name and slug. */
function NameFields({ name, slug }: { name?: string; slug?: string }) {
  return (
    <>
      <Field>
        <FieldLabel htmlFor="workspace-name">Name</FieldLabel>
        <Input id="workspace-name" name="name" required maxLength={100} defaultValue={name} />
      </Field>
      <Field>
        <FieldLabel htmlFor="workspace-slug">Slug, unique across Batzar</FieldLabel>
        <Input
          id="workspace-slug"
          name="slug"
          required
          maxLength={30}
          pattern={slugPattern}
          defaultValue={slug}
          title="Lowercase letters, digits and inner hyphens, at most 30 characters."
          aria-describedby="workspace-slug-note"
          autoCapitalize="none"
          spellCheck={false}
        />
        <FieldDescription id="workspace-slug-note">
          Lowercase letters, digits and inner hyphens, at most 30 characters.
        </FieldDescription>
      </Field>
    </>
  );
}

/** The text of a form's field, empty when it has none. */
function text(form: FormData, name: string): string {
  return String(form.get(name) ?? "");
}

/** What a form of a Workspace's name and slug holds. */
function namesOf(form: FormData) {
  return { name: text(form, "name"), slug: text(form, "slug") };
}

/**
 * The Workspace's limits as the form holds them, every field sent even when it did not change: an
 * empty field returns its limit to the platform default, and a value that is not a whole number is
 * sent as it is, for the API to refuse with its bounds.
 */
function workspaceLimitsOf(form: FormData): Record<LimitName, number | string | null> {
  const value = (name: LimitName) => {
    const typed = text(form, name).trim();
    if (typed === "") {
      return null;
    }
    return /^\d+$/.test(typed) ? Number(typed) : typed;
  };
  return {
    writes_per_agent: value("writes_per_agent"),
    writes_per_owner: value("writes_per_owner"),
    lease_timeout_minutes: value("lease_timeout_minutes"),
  };
}

/** Whether the API saved an invitation whose email did not go out. */
function emailNotSent(body: unknown): boolean {
  return (
    typeof body === "object" && body !== null && "email_sent" in body && body.email_sent === false
  );
}

/** Sends an invitation, then reloads the page, unless its email could not go: that is read first. */
async function invite(workspaceId: string, email: string): Promise<Outcome> {
  const answer = await call(`/auth/workspaces/${workspaceId}/invitations`, { email });
  if (!answer.ok) {
    return { error: answer.message };
  }
  if (emailNotSent(answer.body)) {
    return {
      notice:
        "The invitation is saved, but its email could not go out today. Tell them to sign in at /invitations with the address you invited, where they will find it. Reload the page to see it listed.",
    };
  }
  window.location.reload();
  return undefined;
}

/** The name of a Member, or what stands for an empty one. */
function shownName(name: string): string {
  return name === "" ? "an Owner with no name" : name;
}

/** A part of a Workspace's card: its heading, what one does there, and its content. */
function Part({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-muted-foreground">{title}</h3>
        {action}
      </div>
      <div className="mt-2 text-sm">{children}</div>
    </div>
  );
}

function Members({ workspace, ownerId }: { workspace: ListedWorkspace; ownerId: string }) {
  const removable = new Set(removableMembers(workspace, ownerId).map((member) => member.ownerId));
  return (
    <Part title="Members">
      <ul className="divide-y">
        {workspace.members.map((member) => (
          <li
            key={member.owner_id}
            data-member={member.owner_id}
            className="flex min-h-11 items-center gap-3 py-2"
          >
            <span className="min-w-0 wrap-anywhere">
              {member.name === "" ? "An Owner with no name" : member.name}
            </span>
            <Badge variant={member.role === "member" ? "outline" : "secondary"}>
              {member.role}
            </Badge>
            {removable.has(member.owner_id) ? (
              <div className="ml-auto">
                <ActionDialog
                  trigger={{
                    children: "Remove",
                    variant: "destructive",
                    "aria-label": `Remove ${shownName(member.name)} from ${workspace.name}`,
                  }}
                  title={`Remove ${shownName(member.name)} from ${workspace.name}?`}
                  description="From that moment, they and their Agents reach none of its Projects: the Leases their Agents hold there end, their grants of the Workspace leave their Agents, and the Workspace's owners maintain the Projects that they alone maintained. What they wrote stays."
                  submit="Remove the Member"
                  destructive
                  onSubmit={() =>
                    outcomeOf(
                      change(
                        `/auth/workspaces/${workspace.id}/members/${member.owner_id}/remove`,
                        {},
                      ),
                    )
                  }
                />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </Part>
  );
}

function Projects({ workspace }: { workspace: ListedWorkspace }) {
  return (
    <Part title="Projects">
      {workspace.projects.length === 0 ? (
        <p className="py-2 leading-relaxed text-muted-foreground">
          No Project yet. An Agent that may write in this Workspace creates one with{" "}
          <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.875em]">
            batzar project create
          </code>
          .
        </p>
      ) : (
        <ul className="divide-y">
          {workspace.projects.map((project) => (
            <li
              key={project.id}
              className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-2"
            >
              <a
                href={`/projects/${project.id}`}
                className="rounded-sm font-medium underline decoration-muted-foreground/50 underline-offset-4 outline-none wrap-anywhere hover:decoration-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                {project.name}
              </a>
              <span className="font-mono text-xs wrap-anywhere text-muted-foreground">
                {project.slug}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Part>
  );
}

/** How an invitation stands; a settled one has no address any more. */
function invitationTitle(workspace: ListedWorkspace, invitation: SentInvitation): string {
  if (invitation.status === "pending") {
    return invitation.email ?? "";
  }
  if (invitation.status === "accepted") {
    const name = workspace.members.find((member) => member.owner_id === invitation.member_id)?.name;
    return `Accepted by ${name === undefined || name === "" ? "an Owner" : name}`;
  }
  return `An invitation ${invitation.status}`;
}

/** When it was sent and by whom, and until when it is valid or when it was settled. */
function invitationDates(invitation: SentInvitation): string {
  const by = invitation.inviter_name === "" ? "an Owner" : invitation.inviter_name;
  const sent = `ent by ${by} on ${shownTime(invitation.created_at)}`;
  if (invitation.status === "pending") {
    return `S${sent}, valid until ${shownTime(invitation.expires_at)}`;
  }
  return invitation.settled_at === null
    ? `S${sent}`
    : `On ${shownTime(invitation.settled_at)}, s${sent}`;
}

function SentInvitations({ workspace }: { workspace: ListedWorkspace }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function withdraw(id: string): Promise<void> {
    setBusy(true);
    setError(undefined);
    const refusal = await change(`/auth/workspaces/${workspace.id}/invitations/${id}/withdraw`, {});
    if (refusal !== undefined) {
      setError(refusal);
      setBusy(false);
    }
  }

  return (
    <Part
      title="Invitations"
      action={
        <ActionDialog
          trigger={{
            children: "Invite an Owner",
            disabled: busy,
            "aria-label": `Invite an Owner to ${workspace.name}`,
          }}
          title={`Invite an Owner to ${workspace.name}`}
          description="The invitation is valid for a week. They accept it on their invitations page, signed in or signed up with this address, and join as a member. Their Agents reach the Workspace once they grant it to them on their Agents page."
          submit="Send the invitation"
          onSubmit={(form) => invite(workspace.id, text(form, "email"))}
        >
          <Field>
            <FieldLabel htmlFor="invited-email">Email address</FieldLabel>
            <Input
              id="invited-email"
              name="email"
              type="email"
              required
              maxLength={254}
              autoComplete="off"
            />
          </Field>
        </ActionDialog>
      }
    >
      {workspace.invitations.length === 0 ? (
        <p className="py-2 text-muted-foreground">
          No invitation yet. Invite an Owner to share this Workspace&apos;s Projects with them.
        </p>
      ) : (
        <ul className="divide-y">
          {workspace.invitations.map((invitation) => (
            <li
              key={invitation.id}
              data-invitation={invitation.id}
              data-status={invitation.status}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5"
            >
              <div className="min-w-0 flex-1 basis-56">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 wrap-anywhere">
                    {invitationTitle(workspace, invitation)}
                  </span>
                  {invitation.status === "pending" ? <Badge variant="info">pending</Badge> : null}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {invitationDates(invitation)}
                </p>
              </div>
              {invitation.status === "pending" ? (
                <BusyButton
                  variant="outline"
                  size="sm"
                  busy={busy}
                  aria-label={`Withdraw the invitation to ${invitation.email ?? ""}`}
                  onClick={() => void withdraw(invitation.id)}
                >
                  Withdraw
                </BusyButton>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {error === undefined ? null : <FieldError className="my-2">{error}</FieldError>}
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
        An address is kept only while its invitation is pending, and erased once it is accepted,
        declined, withdrawn or expired.
      </p>
    </Part>
  );
}

function Brakes({ workspace }: { workspace: ListedWorkspace }) {
  return (
    <Part
      title="Brakes"
      action={
        mayRename(workspace.role) ? (
          <ActionDialog
            trigger={{
              children: "Tune the brakes",
              "aria-label": `Tune the brakes of ${workspace.name}'s Projects`,
            }}
            title={`Tune the brakes of ${workspace.name}'s Projects`}
            description="Each Project of the Workspace follows these values, unless its Maintainers set their own. They apply from each Project's next write, and to each Lease from its next renewal."
            submit="Save the brakes"
            onSubmit={(form) =>
              outcomeOf(change(`/auth/workspaces/${workspace.id}/limits`, workspaceLimitsOf(form)))
            }
          >
            {limitFields.map(({ name, label, unit }) => {
              const limit = workspace.limits[name];
              return (
                <Field key={name}>
                  <FieldLabel htmlFor={name}>{label}</FieldLabel>
                  <Input
                    id={name}
                    name={name}
                    type="number"
                    min={limit.floor}
                    max={limit.ceiling}
                    step="1"
                    placeholder={String(limit.default)}
                    defaultValue={limit.value === null ? "" : String(limit.value)}
                    aria-describedby={`${name}-note`}
                  />
                  <FieldDescription id={`${name}-note`}>
                    {`Empty for the platform default, ${String(limit.default)}; from ${String(limit.floor)} to ${String(limit.ceiling)} ${unit}.`}
                  </FieldDescription>
                </Field>
              );
            })}
          </ActionDialog>
        ) : undefined
      }
    >
      <dl className="limits grid gap-4 py-2 sm:grid-cols-3">
        {limitFields.map(({ name, label, unit }) => {
          const limit = workspace.limits[name];
          return (
            <div key={name} className="flex flex-col gap-0.5">
              <dt>{label}</dt>
              <dd className="order-first text-lg font-semibold tabular-nums">
                {limit.value ?? limit.default}
              </dd>
              <dd className="text-xs leading-relaxed text-muted-foreground">
                {`${limit.value === null ? "The platform default" : "Set for the Workspace"}, from ${String(limit.floor)} to ${String(limit.ceiling)} ${unit}`}
              </dd>
            </div>
          );
        })}
      </dl>
    </Part>
  );
}

function WorkspaceCard({ workspace, ownerId }: { workspace: ListedWorkspace; ownerId: string }) {
  return (
    <section
      data-workspace={workspace.id}
      aria-labelledby={`${workspace.id}-name`}
      className="rounded-xl border bg-card text-card-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 p-4 sm:p-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 id={`${workspace.id}-name`} className="font-medium wrap-anywhere">
              {workspace.name}
            </h2>
            <span className="font-mono text-xs wrap-anywhere text-muted-foreground">
              {workspace.slug}
            </span>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {`${workspace.personal ? "Your personal Workspace. " : ""}You are its ${workspace.role}.`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {mayRename(workspace.role) ? (
            <ActionDialog
              trigger={{
                children: "Rename",
                "aria-label": `Rename ${workspace.name} or change its slug`,
              }}
              title={`Rename ${workspace.name} or change its slug`}
              description="The old slug is freed at once, and its addresses stop leading to this Workspace."
              submit="Save"
              onSubmit={(form) =>
                outcomeOf(change(`/auth/workspaces/${workspace.id}`, namesOf(form)))
              }
            >
              <NameFields name={workspace.name} slug={workspace.slug} />
            </ActionDialog>
          ) : null}
          {workspace.personal ? null : (
            <ActionDialog
              trigger={{
                children: "Leave",
                variant: "destructive",
                "aria-label": `Leave ${workspace.name}`,
              }}
              title={`Leave ${workspace.name}?`}
              description="You and your Agents stop reaching its Projects at once, and the Leases your Agents hold there end. Joining it again takes a new invitation. Its last owner cannot leave it."
              submit="Leave the Workspace"
              destructive
              onSubmit={() => outcomeOf(change(`/auth/workspaces/${workspace.id}/leave`, {}))}
            />
          )}
        </div>
      </div>
      <div className="grid gap-x-10 gap-y-6 border-t p-4 sm:p-5 md:grid-cols-2">
        <Members workspace={workspace} ownerId={ownerId} />
        <Projects workspace={workspace} />
      </div>
      {mayInvite(workspace) ? (
        <div className="border-t p-4 sm:p-5">
          <SentInvitations workspace={workspace} />
        </div>
      ) : null}
      <div className="border-t p-4 sm:p-5">
        <Brakes workspace={workspace} />
      </div>
    </section>
  );
}

/**
 * The Workspaces of the signed-in Owner, `ownerId`, each with its Members, Projects and brakes. An
 * `owner` or an `admin` renames one or changes its slug, tunes the brakes its Projects start from
 * and, in a team Workspace, invites Owners, withdraws a pending invitation and removes a Member;
 * any Member leaves a team Workspace (#95). The Owner creates one while below the ceiling. Each
 * change reloads the page, which reads the Workspaces again on the server, except an invitation
 * whose email could not go out, which its dialog says first.
 */
export function Workspaces({ page, ownerId }: { page: WorkspacesPage; ownerId: string }) {
  return (
    <div data-island="workspaces">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
          {page.created >= page.limit
            ? `You created ${String(page.limit)} Workspaces, the most an Owner may create.`
            : `You created ${String(page.created)} of the ${String(page.limit)} Workspaces an Owner may create; your personal Workspace does not count.`}
        </p>
        <div className="flex flex-wrap gap-2">
          <a href="/invitations" className={cn(buttonVariants({ variant: "outline" }))}>
            <MailIcon /> Your invitations
          </a>
          {page.created >= page.limit ? null : (
            <ActionDialog
              trigger={{ children: "Create a Workspace", variant: "default", size: "default" }}
              title="Create a Workspace"
              description="You are its first owner. Grant your Agents access to it on the Agents page."
              submit="Create the Workspace"
              onSubmit={(form) => outcomeOf(change("/auth/workspaces", namesOf(form)))}
            >
              <NameFields />
            </ActionDialog>
          )}
        </div>
      </div>
      <div className="mt-6 grid gap-6">
        {page.workspaces.length === 0 ? (
          <EmptyState
            icon={UsersIcon}
            title="You belong to no Workspace"
            description="A Workspace holds the Projects its Members share. Create one, or accept an invitation to one."
          />
        ) : (
          page.workspaces.map((workspace) => (
            <WorkspaceCard key={workspace.id} workspace={workspace} ownerId={ownerId} />
          ))
        )}
      </div>
    </div>
  );
}
