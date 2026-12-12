// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { LinkedProvider } from "../src/auth/account.ts";
import type { AccountSession } from "../src/auth/session.ts";
import type { ListedWorkspace, ReceivedInvitation } from "../src/auth/workspaces.ts";
import { Account } from "../src/components/Account.tsx";
import { AccountDeletion } from "../src/components/AccountDeletion.tsx";
import { InboxEmail } from "../src/components/InboxEmail.tsx";
import { Invitations } from "../src/components/Invitations.tsx";
import { Workspaces } from "../src/components/Workspaces.tsx";

// The Owner's own pages, rendered in a DOM as their islands render them and used as an Owner uses
// them: the account, their Workspaces and their invitations. What they send the API is what was
// chosen, and only once it was confirmed where it asks.

/** What the page sent the API, in order, and what the API answers next. */
let sent: Array<{ path: string; body: unknown }> = [];
let answer: () => Response = () => Response.json({});
const reload = vi.fn();
const assign = vi.fn();

beforeEach(() => {
  sent = [];
  answer = () => Response.json({});
  vi.stubGlobal("fetch", (path: string, init?: { body?: string }) => {
    sent.push({ path, body: JSON.parse(init?.body ?? "null") as unknown });
    return Promise.resolve(answer());
  });
  vi.spyOn(window.location, "reload").mockImplementation(reload);
  vi.spyOn(window.location, "assign").mockImplementation(assign);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  reload.mockClear();
  assign.mockClear();
});

const refuse = (message: string) => () => Response.json({ message }, { status: 403 });
const button = (name: string) => screen.getByRole("button", { name });
const inDialog = async () => within(await screen.findByRole("dialog"));

const session: AccountSession = {
  owner: { id: "own_ada", name: "Ada", email: "ada@example.test" },
  personal_workspace: { id: "ws_ada", slug: "ada", name: "Ada's Workspace" },
  operator: false,
  signed_in_at: "2026-12-12T09:00:00.000Z",
  recent_sign_in: true,
  passkeys: [
    { id: "pk_1", name: "Laptop", created_at: "2026-12-01T09:00:00.000Z", last_used_at: null },
  ],
};
const github: LinkedProvider = {
  id: "github",
  name: "GitHub",
  linked_at: "2026-12-10T09:00:00.000Z",
};
const google: LinkedProvider = {
  id: "google",
  name: "Google",
  linked_at: "2026-12-11T09:00:00.000Z",
};

describe("the account page", () => {
  test("unlinks the provider the Owner chose, once they confirmed it", async () => {
    const user = userEvent.setup();
    render(<Account session={session} providers={[github, google]} offered={[]} />);

    await user.click(button("Unlink Google"));
    const dialog = await inDialog();
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toEqual([]);

    await user.click(button("Unlink Google"));
    await user.click((await inDialog()).getByRole("button", { name: "Unlink Google" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(sent).toEqual([{ path: "/auth/account/providers/google/unlink", body: {} }]);
  });

  test("says why a provider was not unlinked, and lets the Owner try again", async () => {
    const user = userEvent.setup();
    answer = refuse("Unlinking a provider needs a sign-in of the last 10 minutes.");
    render(<Account session={session} providers={[github]} offered={[]} />);
    await user.click(button("Unlink GitHub"));
    const dialog = await inDialog();
    await user.click(dialog.getByRole("button", { name: "Unlink GitHub" }));
    expect((await dialog.findByRole("alert")).textContent).toContain("needs a sign-in");
    expect(reload).not.toHaveBeenCalled();

    answer = () => Response.json({ unlinked: true });
    await user.click(dialog.getByRole("button", { name: "Unlink GitHub" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });

  test("offers no way to cancel while the provider is being unlinked", async () => {
    const user = userEvent.setup();
    const waiting: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          waiting.push(resolve);
        }),
    );
    render(<Account session={session} providers={[github]} offered={[]} />);
    await user.click(button("Unlink GitHub"));
    const dialog = await inDialog();
    await user.click(dialog.getByRole("button", { name: "Unlink GitHub" }));
    for (const name of ["Cancel", "Unlink GitHub"]) {
      expect(dialog.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
    }
    waiting[0]?.(Response.json({ unlinked: true }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });

  test("names the providers the Owner may link, if any is offered", () => {
    const { rerender } = render(<Account session={session} providers={[]} offered={["GitHub"]} />);
    expect(screen.getByText(/choose GitHub the next time you sign in/)).toBeDefined();
    rerender(<Account session={session} providers={[]} offered={[]} />);
    expect(screen.getByText(/none is offered here/)).toBeDefined();
  });

  test("asks for a recent sign-in only of an Owner whose sign-in is not", () => {
    const { rerender } = render(<Account session={session} providers={[github]} offered={[]} />);
    expect(screen.queryByText(/needs a sign-in from/)).toBeNull();
    rerender(
      <Account session={{ ...session, recent_sign_in: false }} providers={[github]} offered={[]} />,
    );
    expect(screen.getAllByText(/needs a sign-in from/)).toHaveLength(2);
  });

  test("renames the Owner and a passkey, and removes a passkey once confirmed", async () => {
    const user = userEvent.setup();
    render(<Account session={session} providers={[]} offered={[]} />);
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    answer = refuse("Not now.");
    await user.type(name, "Ada L.{Enter}");
    expect((await screen.findByRole("alert")).textContent).toBe("Not now.");

    const passkey = screen.getByRole("textbox", { name: "Passkey name" });
    await user.clear(passkey);
    await user.type(passkey, "Desk{Enter}");
    await waitFor(() => expect(sent).toHaveLength(2));
    await waitFor(() => expect(button("Remove Laptop")).toHaveProperty("disabled", false));

    answer = () => Response.json({});
    await user.click(button("Remove Laptop"));
    expect(sent).toHaveLength(2);
    await user.click((await inDialog()).getByRole("button", { name: "Remove the passkey" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(sent).toEqual([
      { path: "/auth/update-user", body: { name: "Ada L." } },
      { path: "/auth/passkey/update-passkey", body: { id: "pk_1", name: "Desk" } },
      { path: "/auth/passkey/delete-passkey", body: { id: "pk_1" } },
    ]);
  });

  test("turns the Inbox email off, keeping the delay it had", async () => {
    const user = userEvent.setup();
    render(<InboxEmail settings={{ enabled: true, delay_minutes: 240, delays: [60, 240] }} />);
    const choice = screen.getByRole("combobox", { name: "Email me" });
    expect(choice.textContent).toContain("4 hours after the first item that waits");
    await user.click(choice);
    await user.click(await screen.findByRole("option", { name: "Never" }));
    await user.click(button("Save"));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(sent).toEqual([
      { path: "/auth/account/inbox-email", body: { enabled: false, delay_minutes: 240 } },
    ]);
  });

  test("deletes the account with the address typed, or says why not", async () => {
    const user = userEvent.setup();
    render(<AccountDeletion email="ada@example.test" allowed />);
    answer = refuse("The address typed is not the account's.");
    await user.type(
      screen.getByRole("textbox", { name: /Type your address, ada@example.test/ }),
      "eve@example.test",
    );
    await user.click(button("Delete my account for good"));
    expect((await screen.findByRole("alert")).textContent).toContain("not the account's");
    expect(sent).toEqual([{ path: "/auth/account/delete", body: { email: "eve@example.test" } }]);
    expect(assign).not.toHaveBeenCalled();
  });
});

const limit = { value: null, default: 120, floor: 10, ceiling: 1200 };
const team: ListedWorkspace = {
  id: "ws_team",
  slug: "platform",
  name: "Platform",
  personal: false,
  created_at: "2026-12-02T09:00:00.000Z",
  role: "owner",
  members: [
    { owner_id: "own_ada", name: "Ada", role: "owner", joined_at: "2026-12-02T09:00:00.000Z" },
    { owner_id: "own_bob", name: "Bob", role: "member", joined_at: "2026-12-03T09:00:00.000Z" },
  ],
  projects: [],
  invitations: [
    {
      id: "inv_1",
      email: "grace@example.test",
      role: "member",
      status: "pending",
      inviter_id: "own_ada",
      inviter_name: "Ada",
      member_id: null,
      created_at: "2026-12-05T09:00:00.000Z",
      expires_at: "2026-12-12T09:00:00.000Z",
      settled_at: null,
    },
  ],
  limits: {
    writes_per_agent: { ...limit, value: 300 },
    writes_per_owner: limit,
    lease_timeout_minutes: limit,
  },
};
const showTeam = (created = 1) =>
  render(<Workspaces page={{ workspaces: [team], created, limit: 5 }} ownerId="own_ada" />);

describe("the Workspaces page", () => {
  test.each([
    ["Remove Bob from Platform", "Remove the Member", "/members/own_bob/remove"],
    ["Leave Platform", "Leave the Workspace", "/leave"],
  ])("asks before it acts: %s", async (opens, confirms, path) => {
    const user = userEvent.setup();
    showTeam();
    await user.click(button(opens));
    const dialog = await inDialog();
    expect(sent).toEqual([]);
    await user.click(dialog.getByRole("button", { name: confirms }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(sent).toEqual([{ path: `/auth/workspaces/ws_team${path}`, body: {} }]);
  });

  test("creates a Workspace, keeping what was typed when the slug is taken", async () => {
    const user = userEvent.setup();
    showTeam();
    await user.click(button("Create a Workspace"));
    const dialog = await inDialog();
    await user.type(dialog.getByRole("textbox", { name: "Name" }), "Data");
    const slug = dialog.getByRole("textbox", { name: /Slug/ });
    answer = refuse("This slug is taken.");
    await user.type(slug, "data{Enter}");
    expect((await dialog.findByRole("alert")).textContent).toBe("This slug is taken.");
    answer = () => Response.json({});
    await user.type(slug, "-team{Enter}");
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(sent).toEqual([
      { path: "/auth/workspaces", body: { name: "Data", slug: "data" } },
      { path: "/auth/workspaces", body: { name: "Data", slug: "data-team" } },
    ]);
  });

  test("offers no Workspace past the ceiling, and says why", () => {
    showTeam(5);
    expect(screen.queryByRole("button", { name: "Create a Workspace" })).toBeNull();
    expect(screen.getByText(/You created 5 Workspaces, the most/)).toBeDefined();
  });

  test("renames a Workspace, and tunes its brakes, an empty one following the platform", async () => {
    const user = userEvent.setup();
    showTeam();
    await user.click(button("Rename Platform or change its slug"));
    const rename = await inDialog();
    await user.type(rename.getByRole("textbox", { name: "Name" }), " team");
    answer = refuse("Not now.");
    await user.click(rename.getByRole("button", { name: "Save" }));
    await rename.findByRole("alert");
    await user.click(rename.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    answer = () => Response.json({});
    await user.click(button("Tune the brakes of Platform's Projects"));
    const brakes = await inDialog();
    await user.clear(brakes.getByRole("spinbutton", { name: /Writes per Agent/ }));
    await user.type(brakes.getByRole("spinbutton", { name: /Writes per Owner/ }), "600");
    await user.click(brakes.getByRole("button", { name: "Save the brakes" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(sent).toEqual([
      { path: "/auth/workspaces/ws_team", body: { name: "Platform team", slug: "platform" } },
      {
        path: "/auth/workspaces/ws_team/limits",
        body: { writes_per_agent: null, writes_per_owner: 600, lease_timeout_minutes: null },
      },
    ]);
  });

  test("invites an Owner, and says so when the invitation's email could not go out", async () => {
    const user = userEvent.setup();
    answer = () => Response.json({ email_sent: false });
    showTeam();
    await user.click(button("Invite an Owner to Platform"));
    const dialog = await inDialog();
    await user.type(dialog.getByRole("textbox", { name: "Email address" }), "eve@example.test");
    await user.click(dialog.getByRole("button", { name: "Send the invitation" }));
    expect((await dialog.findByRole("status")).textContent).toContain(
      "its email could not go out today",
    );
    expect(reload).not.toHaveBeenCalled();
    expect(sent).toEqual([
      { path: "/auth/workspaces/ws_team/invitations", body: { email: "eve@example.test" } },
    ]);
    // Read, the page reloads, so that the invitation shows in the list.
    await user.click(dialog.getByRole("button", { name: "Close" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  test("withdraws a pending invitation", async () => {
    const user = userEvent.setup();
    showTeam();
    await user.click(button("Withdraw the invitation to grace@example.test"));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(sent).toEqual([
      { path: "/auth/workspaces/ws_team/invitations/inv_1/withdraw", body: {} },
    ]);
  });
});

const invitation = (id: string, name: string): ReceivedInvitation => ({
  id,
  workspace: { id: `ws_${id}`, slug: id, name },
  role: "member",
  inviter_name: "Eve",
  created_at: "2026-12-06T09:00:00.000Z",
  expires_at: "2026-12-13T09:00:00.000Z",
});

describe("the invitations page", () => {
  test("declines one invitation, and joins another Workspace", async () => {
    const user = userEvent.setup();
    render(<Invitations invitations={[invitation("data", "Data"), invitation("us", "US")]} />);
    answer = refuse("This invitation expired.");
    await user.click(button("Decline the invitation to US"));
    const alert = await screen.findByRole("alert");
    expect(alert.closest("[data-invitation]")?.getAttribute("data-invitation")).toBe("us");

    answer = () => Response.json({});
    await user.click(button("Join Data"));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/workspaces"));
    expect(sent).toEqual([
      { path: "/auth/invitations/us/decline", body: {} },
      { path: "/auth/invitations/data/accept", body: {} },
    ]);
  });
});
