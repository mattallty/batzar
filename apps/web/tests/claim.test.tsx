// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { AgentsPage } from "../src/auth/agents.ts";
import type { ClaimPage, ClientConsentPage } from "../src/auth/claim.ts";
import { Agents } from "../src/components/Agents.tsx";
import { Claim } from "../src/components/Claim.tsx";
import { ClientConsent } from "../src/components/ClientConsent.tsx";

// The pages where an Owner decides what an Agent may reach (ADR-0005), rendered in a DOM as their
// islands render them and filled in as an Owner does: what they send the API is what was chosen.

/** What the page sent the API, in order, and what the API answers next. */
let sent: Array<{ path: string; body: unknown }> = [];
let answer: () => Response = () => Response.json({});

beforeEach(() => {
  sent = [];
  answer = () => Response.json({});
  vi.stubGlobal("fetch", (path: string, init?: { body?: string }) => {
    sent.push({ path, body: JSON.parse(init?.body ?? "null") as unknown });
    return Promise.resolve(answer());
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const choices = {
  workspaces: [{ id: "ws_ada", slug: "ada", name: "Ada's Workspace" }],
  projects: [
    { id: "prj_site", slug: "website", name: "Website" },
    { id: "prj_docs", slug: "docs", name: "Docs" },
  ],
  agents: {
    count: 1,
    limit: 25,
    items: [
      {
        id: "agt_build",
        handle: "build-bot",
        scope: {
          workspaces: [{ id: "ws_ada", access: "read" as const }],
          projects: [],
          public_write: true,
          follows: ["same_owner" as const, "maintainer" as const],
        },
      },
    ],
  },
};
const claimPage: ClaimPage = {
  ...choices,
  claim: { state: "pending", expires_at: "2026-12-12T10:10:00.000Z" },
};
const consentPage: ClientConsentPage = {
  ...choices,
  client: { id: "https://client.test/c.json", name: "Assistant", uri: null, redirect_host: "a" },
};

/** Opens a list and picks one of its options. */
async function pick(list: string, option: string): Promise<void> {
  await userEvent.click(screen.getByRole("combobox", { name: list }));
  await userEvent.click(await screen.findByRole("option", { name: option }));
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
}

/** What the page says the Owner grants. */
function granted(): string {
  return screen.getByRole("region", { name: "What you grant" }).textContent;
}

describe("the claim page", () => {
  test("claims a new Agent with nothing granted but what the Owner chose", async () => {
    answer = () => Response.json({ handle: "new-bot" });
    render(<Claim attempt="clk_1" page={claimPage} />);
    expect(granted()).toContain("Read and writeNothing");
    expect(granted()).toContain("Acts on requests fromYou, and your other Agents");

    await userEvent.type(screen.getByLabelText("Code"), "123 456");
    await userEvent.type(screen.getByLabelText("Handle"), "new-bot");
    await pick("Project Website (website)", "Read and write");
    await pick("Project Docs (docs)", "Read");
    await userEvent.click(screen.getByRole("checkbox", { name: "Outsiders" }));
    expect(granted()).toContain("Read and writeProject Website");
    expect(granted()).toContain("ReadProject Docs");
    expect(granted()).toContain("You, and your other Agents; Outsiders");

    await userEvent.click(screen.getByRole("button", { name: "Claim this Agent" }));
    expect((await screen.findByRole("status")).textContent).toContain("You claimed new-bot.");
    expect(sent).toEqual([
      {
        path: "/auth/claim",
        body: {
          attempt: "clk_1",
          code: "123456",
          handle: "new-bot",
          workspaces: [],
          projects: [
            { id: "prj_site", access: "write" },
            { id: "prj_docs", access: "read" },
          ],
          public_write: false,
          follows: ["same_owner", "outsider"],
        },
      },
    ]);
  });

  test("attaches to one of the Owner's Agents, from the scope it has", async () => {
    answer = () => Response.json({ handle: "build-bot" });
    render(<Claim attempt="clk_1" page={claimPage} />);
    await userEvent.type(screen.getByLabelText("Code"), "123456");
    await pick("Agent", "Attach to build-bot");
    expect(screen.queryByLabelText("Handle")).toBeNull();
    expect(granted()).toContain("ReadWorkspace Ada's Workspace");
    await userEvent.click(screen.getByRole("button", { name: "Attach to build-bot" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      "Its previous registration no longer works.",
    );
    expect(sent[0]?.body).toEqual({
      attempt: "clk_1",
      code: "123456",
      agent_id: "agt_build",
      workspaces: [{ id: "ws_ada", access: "read" }],
      projects: [],
      public_write: true,
      follows: ["same_owner", "maintainer"],
    });
  });

  test("never says the Agent gets less than a Workspace's access gives it", async () => {
    render(<Claim attempt="clk_1" page={claimPage} />);
    await pick("Project Docs (docs)", "Read");
    expect(granted()).not.toContain("It can also write");
    await pick("Workspace Ada's Workspace (ada)", "Read and write");
    expect(granted()).toContain("Workspace Ada's Workspace, with every Project in it");
    expect(granted()).toContain("It can also write in a Project listed under Read");
    expect(granted()).toContain("Public ProjectsRead, and write only in those granted above");
  });

  test("grants an access and refuses the claim from the keyboard alone", async () => {
    render(<Claim attempt="clk_1" page={claimPage} />);
    await userEvent.type(screen.getByLabelText("Code"), "123456");
    screen.getByRole("combobox", { name: /^Workspace/ }).focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("listbox");
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(granted()).toContain("ReadWorkspace Ada's Workspace"));
    screen.getByRole("button", { name: "Refuse" }).focus();
    await userEvent.keyboard("{Enter}");
    expect((await screen.findByRole("status")).textContent).toContain("You refused the claim.");
    expect(sent).toEqual([
      { path: "/auth/claim/refuse", body: { attempt: "clk_1", code: "123456" } },
    ]);
  });

  test("says why the API refused, and keeps what was typed", async () => {
    answer = () => Response.json({ message: "Wrong code.", hint: "Try again." }, { status: 400 });
    render(<Claim attempt="clk_1" page={claimPage} />);
    await userEvent.type(screen.getByLabelText("Code"), "123456");
    await userEvent.type(screen.getByLabelText("Handle"), "new-bot");
    await userEvent.click(screen.getByRole("button", { name: "Claim this Agent" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Wrong code. Try again.");
    expect(screen.getByLabelText("Handle")).toHaveProperty("value", "new-bot");
  });

  test("lets an Owner with no place left only attach", async () => {
    const full = { ...claimPage, agents: { ...claimPage.agents, count: 25 } };
    render(<Claim attempt="clk_1" page={full} />);
    expect(screen.getByRole("button", { name: "Claim this Agent" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("alert").textContent).toContain("You already have 25 Agents");
    await pick("Agent", "Attach to build-bot");
    expect(screen.getByRole("button", { name: "Attach to build-bot" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the consent screen of an MCP client", () => {
  test("connects the client with the scope chosen, and goes back to it", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    answer = () => Response.json({ redirect_to: "http://127.0.0.1:33418/callback?code=1" });
    render(<ClientConsent query="client_id=c&sig=abc" page={consentPage} />);
    await userEvent.type(screen.getByLabelText("Handle"), "chat-bot");
    await pick("Workspace Ada's Workspace (ada)", "Read and write");
    await userEvent.click(screen.getByRole("button", { name: "Connect Assistant" }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("http://127.0.0.1:33418/callback?code=1"),
    );
    expect(sent).toEqual([
      {
        path: "/auth/claim/client",
        body: {
          oauth_query: "client_id=c&sig=abc",
          handle: "chat-bot",
          workspaces: [{ id: "ws_ada", access: "write" }],
          projects: [],
          public_write: false,
          follows: ["same_owner"],
        },
      },
    ]);
  });

  test("refuses the client, and goes back to it", async () => {
    const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    answer = () => Response.json({ redirect_to: "http://127.0.0.1:33418/callback?error=1" });
    render(<ClientConsent query="client_id=c&sig=abc" page={consentPage} />);
    await userEvent.click(screen.getByRole("button", { name: "Refuse" }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(sent).toEqual([
      { path: "/auth/claim/client/refuse", body: { oauth_query: "client_id=c&sig=abc" } },
    ]);
  });
});

describe("the Agents page", () => {
  const page: AgentsPage = {
    ...choices,
    count: 1,
    limit: 25,
    agents: [
      {
        id: "agt_build",
        handle: "build-bot",
        scope: choices.agents.items[0]?.scope ?? {
          workspaces: [],
          projects: [],
          public_write: false,
        },
        scope_description: "It may read 1 Workspace.",
        created_at: "2026-12-01T09:00:00.000Z",
        last_active_at: null,
        identity_expires_at: null,
        revoked_at: null,
      },
    ],
  };

  test("revokes an Agent only once the Owner confirmed it", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    render(<Agents page={page} />);
    await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("dialog", { name: "Revoke build-bot?" });
    expect(dialog.textContent).toContain("for good");
    await userEvent.click(screen.getByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await userEvent.click(await screen.findByRole("button", { name: "Revoke it for good" }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(sent).toEqual([{ path: "/auth/agents/agt_build/revoke", body: {} }]);
  });

  test("saves the scope the Owner changed", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    render(<Agents page={page} />);
    await userEvent.click(screen.getByText("Change what it may reach"));
    await pick("Workspace Ada's Workspace (ada)", "No access");
    await userEvent.click(screen.getByRole("button", { name: "Save the scope" }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(sent).toEqual([
      {
        path: "/auth/agents/agt_build/scope",
        body: {
          workspaces: [],
          projects: [],
          public_write: true,
          follows: ["same_owner", "maintainer"],
        },
      },
    ]);
  });
});
