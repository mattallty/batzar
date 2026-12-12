// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { WaitlistEntry, WaitlistPage } from "../src/auth/waitlist.ts";
import { WaitlistAdmissions } from "../src/components/WaitlistAdmissions.tsx";

// The Operators' Waitlist, used as an Operator would, over a stand-in for the API that keeps its
// entries: what the page shows after a change is what the API then lists.

const entry = (id: string, email: string): WaitlistEntry => ({
  id,
  email,
  note: `The note of ${email}`,
  joined_by: "form",
  joined_at: "2026-12-11T09:30:00.000Z",
  admitted: false,
  admitted_at: null,
  email_sent: false,
  email_sent_at: null,
});

/** The entry once its Admission's email went. */
const sent = (one: WaitlistEntry): WaitlistEntry => ({
  ...one,
  email_sent: true,
  email_sent_at: "2026-12-12T11:00:00.000Z",
});

/** An API with two entries and `emailsLeft` emails in the share; `calls` are its changes. */
function anApi(emailsLeft: number) {
  const calls: Array<string> = [];
  const api = {
    calls,
    readsFail: false,
    changesFail: false,
    page: {
      entries: [entry("wle_2", "ada@example.test"), entry("wle_1", "bob@example.test")],
      next_cursor: null,
      invitation_emails_left: emailsLeft,
    } as WaitlistPage,
    /** Sends the emails that wait, as the API's job does once the share has room. */
    sendWaiting() {
      api.page = {
        ...api.page,
        entries: api.page.entries.map((one) => (one.admitted ? sent(one) : one)),
      };
    },
  };
  vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET") {
      return Promise.resolve(
        api.readsFail ? new Response(null, { status: 500 }) : Response.json(api.page),
      );
    }
    calls.push(`${method} ${path}`);
    if (api.changesFail) {
      return Promise.resolve(Response.json({ message: "Try again later." }, { status: 503 }));
    }
    const id = path.split("/")[4];
    const found = api.page.entries.find((one) => one.id === id);
    if (found === undefined) {
      return Promise.resolve(
        Response.json({ message: "No Waitlist entry has this identifier." }, { status: 404 }),
      );
    }
    if (method === "DELETE") {
      api.page = { ...api.page, entries: api.page.entries.filter((one) => one !== found) };
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const left = api.page.invitation_emails_left;
    const admitted = { ...found, admitted: true, admitted_at: "2026-12-12T10:00:00.000Z" };
    const after = left > 0 ? sent(admitted) : admitted;
    api.page = {
      ...api.page,
      entries: api.page.entries.map((one) => (one === found ? after : one)),
      invitation_emails_left: Math.max(0, left - 1),
    };
    return Promise.resolve(Response.json(after));
  });
  return api;
}

/** The row of the entry of `email`. */
function row(email: string): HTMLElement {
  const found = screen.getByRole("heading", { name: email }).closest("li");
  if (found === null) {
    throw new Error(`${email} is in no row.`);
  }
  return found;
}

/** Asks for `action` on the entry of `email`: the dialog that confirms it. */
async function ask(action: "Admit" | "Remove", email: string): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole("button", { name: `${action} ${email}` }));
  return screen.findByRole("dialog", { name: `${action} ${email}?` });
}

async function confirm(action: "Admit" | "Remove", email: string): Promise<void> {
  const dialog = await ask(action, email);
  await userEvent.click(within(dialog).getByRole("button", { name: action }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: /\?$/ })).toBeNull());
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Operators' Waitlist", () => {
  test("admits an entry once confirmed, which sends its email and takes one from the share", async () => {
    const api = anApi(2);
    render(<WaitlistAdmissions initial={api.page} />);
    expect(screen.getByText("2 Admission emails left today")).toBeTruthy();

    const dialog = await ask("Admit", "ada@example.test");
    expect(dialog.textContent).toContain("An email asks this address to create its account.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.calls).toEqual([]);

    await confirm("Admit", "ada@example.test");
    expect(api.calls).toEqual(["POST /auth/operator/waitlist/wle_2/admit"]);
    expect(within(row("ada@example.test")).getByText("Email sent")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Admit ada@example.test" })).toBeNull();
    expect(screen.getByText("1 Admission email left today")).toBeTruthy();
    // Its button is gone: the focus stays on the entry rather than going to the top of the page.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Remove ada@example.test" }),
      ),
    );
    expect(within(row("bob@example.test")).queryByText(/Email/)).toBeNull();
  });

  test("shows the email of an Admission as waiting once the share is spent, then as sent once it goes", async () => {
    const api = anApi(0);
    const { unmount } = render(<WaitlistAdmissions initial={api.page} />);
    expect(screen.getByText("No Admission email left today")).toBeTruthy();
    const dialog = await ask("Admit", "ada@example.test");
    expect(dialog.textContent).toContain("waits for room");
    await userEvent.click(within(dialog).getByRole("button", { name: "Admit" }));
    expect(await within(row("ada@example.test")).findByText("Email waiting")).toBeTruthy();

    api.sendWaiting();
    unmount();
    render(<WaitlistAdmissions initial={api.page} />);
    expect(within(row("ada@example.test")).getByText("Email sent")).toBeTruthy();
    expect(screen.queryByText("Email waiting")).toBeNull();
  });

  test("removes an entry once confirmed, down to an empty Waitlist", async () => {
    const api = anApi(2);
    render(<WaitlistAdmissions initial={api.page} />);
    await confirm("Remove", "ada@example.test");
    expect(api.calls).toEqual(["DELETE /auth/operator/waitlist/wle_2"]);
    expect(screen.queryByRole("heading", { name: "ada@example.test" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Admit bob@example.test" }),
      ),
    );

    await confirm("Remove", "bob@example.test");
    expect(screen.getByText("Nobody is waiting")).toBeTruthy();
  });

  test("says why a change failed, and drops an entry that is gone", async () => {
    const api = anApi(2);
    render(<WaitlistAdmissions initial={api.page} />);
    api.page = { ...api.page, entries: api.page.entries.slice(1) };
    await confirm("Admit", "ada@example.test");
    expect(await screen.findByText("No Waitlist entry has this identifier.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "ada@example.test" })).toBeNull();
  });

  test("keeps the entry and the focus on its button when a removal fails", async () => {
    const api = anApi(2);
    api.changesFail = true;
    render(<WaitlistAdmissions initial={api.page} />);
    await confirm("Remove", "ada@example.test");
    expect(await screen.findByText("Try again later.")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Remove ada@example.test" }),
      ),
    );
  });

  test("asks to reload when the Waitlist cannot be read again after a change", async () => {
    const api = anApi(2);
    render(<WaitlistAdmissions initial={api.page} />);
    api.readsFail = true;
    await confirm("Admit", "ada@example.test");
    expect(await screen.findByText(/could not be read again\. Reload the page/)).toBeTruthy();
  });
});
