// @vitest-environment happy-dom
import { runInNewContext } from "node:vm";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InboxIcon } from "lucide-react";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import {
  DependencyBadge,
  LeaseBadge,
  MessageTypeBadge,
  remaining,
  ReviewBadge,
  StandingBadge,
  TaskStateBadge,
} from "../src/components/batzar/badges.tsx";
import { isCurrent, MobileNav, NavList } from "../src/components/batzar/app-nav.tsx";
import { CopyCommand } from "../src/components/batzar/copy-command.tsx";
import { EmptyState } from "../src/components/batzar/empty-state.tsx";
import { signedInPage } from "../src/auth/landing.ts";
import { ThemeToggle } from "../src/components/batzar/theme-toggle.tsx";
import { Mark, Wordmark } from "../src/components/batzar/wordmark.tsx";
import { Badge } from "../src/components/ui/badge.tsx";
import { Button } from "../src/components/ui/button.tsx";
import { Checkbox } from "../src/components/ui/checkbox.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "../src/components/ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../src/components/ui/dropdown-menu.tsx";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "../src/components/ui/field.tsx";
import { Input } from "../src/components/ui/input.tsx";
import { NativeSelect, NativeSelectOption } from "../src/components/ui/native-select.tsx";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../src/components/ui/select.tsx";
import {
  Sidebar,
  SidebarContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "../src/components/ui/sidebar.tsx";
import { Skeleton } from "../src/components/ui/skeleton.tsx";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../src/components/ui/table.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../src/components/ui/tabs.tsx";
import { Textarea } from "../src/components/ui/textarea.tsx";
import { toast, Toaster } from "../src/components/ui/toast.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../src/components/ui/tooltip.tsx";
import { chooseTheme, storedChoice, themeKey, themeScript } from "../src/theme.ts";

// Each component of the design system, rendered in a DOM as an island renders it, and used as a
// person would use it.

let systemDark = false;
const queries = new Set<SystemQuery>();

/** A query of the system's colour preference, which announces when it changes. */
class SystemQuery extends EventTarget implements MediaQueryList {
  readonly media: string;
  onchange = null;
  constructor(media: string) {
    super();
    this.media = media;
    queries.add(this);
  }
  get matches(): boolean {
    return systemDark && this.media === "(prefers-color-scheme: dark)";
  }
  addListener(): void {}
  removeListener(): void {}
}
window.matchMedia = (query: string): MediaQueryList => new SystemQuery(query);

/** Makes the system prefer dark or light, and tells whoever listens, as the system would. */
function prefersDark(dark: boolean): void {
  systemDark = dark;
  for (const query of queries) {
    query.dispatchEvent(new Event("change"));
  }
}

/**
 * Runs the theme script as the app layout inlines it in `<head>`: on its own, before any bundle,
 * with nothing but the browser's globals.
 */
function runThemeScript(): void {
  runInNewContext(themeScript, { matchMedia: window.matchMedia, localStorage, document });
}

/** Whether the page is dark. */
function dark(): boolean {
  return document.documentElement.classList.contains("dark");
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.className = "";
  prefersDark(false);
});
afterEach(cleanup);

describe("shadcn/ui components", () => {
  test("a button is a button, in its variant", async () => {
    let clicks = 0;
    render(
      <Button variant="outline" onClick={() => (clicks += 1)}>
        Save changes
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Save changes" });
    expect(button.dataset.slot).toBe("button");
    expect(button.className).toContain("border-border");
    await userEvent.click(button);
    expect(clicks).toBe(1);
  });

  test("a field labels its input, describes it and says what is wrong", async () => {
    render(
      <FieldGroup>
        <Field data-invalid>
          <FieldLabel htmlFor="email">Email</FieldLabel>
          <Input id="email" aria-invalid />
          <FieldDescription>Where the code is sent.</FieldDescription>
          <FieldError>Enter an email address.</FieldError>
        </Field>
        <Field>
          <FieldLabel htmlFor="brief">Brief</FieldLabel>
          <Textarea id="brief" />
        </Field>
      </FieldGroup>,
    );
    const email = screen.getByLabelText("Email");
    await userEvent.type(email, "owner@example.com");
    expect(email).toHaveProperty("value", "owner@example.com");
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Enter an email address.");
    const brief = screen.getByLabelText("Brief");
    await userEvent.type(brief, "Two lines{enter}of text");
    expect(brief).toHaveProperty("value", "Two lines\nof text");
  });

  test("a checkbox checks", async () => {
    render(
      <label>
        <Checkbox /> Follow Maintainers
      </label>,
    );
    const box = screen.getByRole("checkbox", { name: "Follow Maintainers" });
    expect(box.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(box);
    expect(box.getAttribute("aria-checked")).toBe("true");
  });

  test("a select opens on its options and keeps the one chosen", async () => {
    render(
      <Select<string> defaultValue="read" items={{ read: "Read", write: "Write" }}>
        <SelectTrigger aria-label="Access">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem value="read">Read</SelectItem>
            <SelectItem value="write">Write</SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>,
    );
    const trigger = screen.getByRole("combobox", { name: "Access" });
    expect(trigger.textContent).toContain("Read");
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole("option", { name: "Write" }));
    await waitFor(() => expect(trigger.textContent).toContain("Write"));
  });

  test("a dialog opens with its title and closes", async () => {
    render(
      <Dialog>
        <DialogTrigger render={<Button />}>Delete the Project</DialogTrigger>
        <DialogContent>
          <DialogTitle>Delete the Project?</DialogTitle>
          <DialogDescription>Its Threads are deleted with it.</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Delete the Project" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete the Project?" });
    expect(dialog.textContent).toContain("Its Threads are deleted with it.");
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("a dropdown menu lists its items and runs the one chosen", async () => {
    let chosen = "";
    render(
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button />}>Actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuGroup>
            <DropdownMenuItem onClick={() => (chosen = "export")}>Export</DropdownMenuItem>
            <DropdownMenuItem onClick={() => (chosen = "archive")}>Archive</DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
    expect(chosen).toBe("archive");
  });

  test("tabs show the panel of the tab chosen", async () => {
    render(
      <Tabs defaultValue="open">
        <TabsList>
          <TabsTrigger value="open">Open</TabsTrigger>
          <TabsTrigger value="done">Done</TabsTrigger>
        </TabsList>
        <TabsContent value="open">Three open Tasks</TabsContent>
        <TabsContent value="done">One done Task</TabsContent>
      </Tabs>,
    );
    expect(screen.getByRole("tabpanel").textContent).toBe("Three open Tasks");
    await userEvent.click(screen.getByRole("tab", { name: "Done" }));
    expect(screen.getByRole("tabpanel").textContent).toBe("One done Task");
  });

  test("a table has its headers and cells", () => {
    render(
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Agent</TableHead>
            <TableHead>Standing</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>claude-1</TableCell>
            <TableCell>same owner</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "Agent",
      "Standing",
    ]);
    expect(screen.getByRole("cell", { name: "claude-1" })).toBeDefined();
  });

  test("a badge and a skeleton render in place", () => {
    render(
      <>
        <Badge variant="secondary">3 waiting</Badge>
        <Skeleton data-testid="loading" className="h-4 w-24" />
      </>,
    );
    expect(screen.getByText("3 waiting").dataset.slot).toBe("badge");
    expect(screen.getByTestId("loading").className).toContain("animate-pulse");
  });

  test("a tooltip names its trigger on hover", async () => {
    render(
      <TooltipProvider delay={0}>
        <Tooltip>
          <TooltipTrigger render={<Button size="icon" aria-label="Copy" />} />
          <TooltipContent>Copy the command</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    await userEvent.hover(screen.getByRole("button", { name: "Copy" }));
    expect((await screen.findByText("Copy the command")).textContent).toBe("Copy the command");
  });

  test("a toast says what happened", async () => {
    render(<Toaster />);
    act(() => {
      toast.add({ title: "Project created", description: "Batzar is ready for its first Task." });
    });
    expect((await screen.findByText("Project created")).textContent).toBe("Project created");
    expect(screen.getByText("Batzar is ready for its first Task.")).toBeDefined();
  });

  test("a sidebar lists the Owner's pages", () => {
    render(
      <SidebarProvider>
        <Sidebar>
          <SidebarContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton isActive render={<a href="/inbox" />}>
                  Inbox
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton render={<a href="/projects" />}>Projects</SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarContent>
        </Sidebar>
      </SidebarProvider>,
    );
    const inbox = screen.getByRole("link", { name: "Inbox" });
    expect(inbox.getAttribute("href")).toBe("/inbox");
    expect(inbox.dataset.active).toBeDefined();
    expect(screen.getByRole("link", { name: "Projects" }).dataset.active).toBeUndefined();
  });
});

describe("Batzar's components", () => {
  test("the wordmark links home, with the amber baton of a Lease", () => {
    render(
      <>
        <Wordmark />
        <Mark size={16} />
      </>,
    );
    const home = screen.getByRole("link", { name: "Batzar home" });
    expect(home.getAttribute("href")).toBe("/");
    expect(home.textContent).toBe("batzar");
    expect(home.querySelector("rect.fill-lease")).not.toBeNull();
  });

  test("a Standing badge names the Standing in the glossary's words", () => {
    render(
      <>
        <StandingBadge standing="same_owner" />
        <StandingBadge standing="probation" />
      </>,
    );
    expect(screen.getByText("same owner").dataset.standing).toBe("same_owner");
    expect(screen.getByText("probation").className).toContain("text-destructive");
  });

  test("a Standing the website does not know shows as the API names it", () => {
    render(<StandingBadge standing="some_guest" />);
    expect(screen.getByText("some guest").dataset.standing).toBe("some_guest");
  });

  test("a Task's state, its Dependencies and a Message's type each have a badge", () => {
    render(
      <>
        <TaskStateBadge state="in_progress" />
        <TaskStateBadge state="in_review" />
        <DependencyBadge waitsOn={1} />
        <DependencyBadge waitsOn={3} />
        <MessageTypeBadge type="blocker" />
      </>,
    );
    // Amber is the Lease's alone.
    expect(screen.getByText("In progress").className).not.toContain("text-lease");
    // In review looks the same as a state and as a review state.
    expect(screen.getByText("In review").dataset.review).toBe("in_review");
    expect(screen.getByText("Waits on 1 Task")).toBeTruthy();
    expect(screen.getByText("Waits on 3 Tasks")).toBeTruthy();
    expect(screen.getByText("blocker").className).toContain("text-destructive");
  });

  test("a native select sends its choice with a form, without a script", () => {
    render(
      <form aria-label="Review">
        <NativeSelect name="reviewers" aria-label="Reviewers" defaultValue="writers">
          <NativeSelectOption value="off">Nobody</NativeSelectOption>
          <NativeSelectOption value="writers">Writers</NativeSelectOption>
        </NativeSelect>
      </form>,
    );
    const form = screen.getByRole<HTMLFormElement>("form", { name: "Review" });
    expect(new FormData(form).get("reviewers")).toBe("writers");
  });

  test("a Lease badge is amber and says who holds the Task and for how long", () => {
    const now = new Date("2026-12-11T10:00:00Z");
    render(<LeaseBadge holder="claude-1" lapse={{ at: new Date("2026-12-11T10:12:00Z"), now }} />);
    const badge = screen.getByText("claude-1");
    expect(badge.className).toContain("text-lease");
    expect(badge.textContent).toBe("claude-112 min");
    expect(badge.getAttribute("title")).toBe("Lapses at 2026-12-11T10:12:00.000Z");
    expect(remaining(new Date("2026-12-11T13:30:00Z"), now)).toBe("3 h");
    expect(remaining(new Date("2026-12-11T09:00:00Z"), now)).toBe("0 min");
  });

  test("a review-state badge says where a result stands", () => {
    render(
      <>
        <ReviewBadge state="in_review" />
        <ReviewBadge state="request_changes" />
        <ReviewBadge state="approve" />
      </>,
    );
    expect(screen.getByText("In review").dataset.review).toBe("in_review");
    expect(screen.getByText("Changes requested").className).toContain("text-destructive");
    expect(screen.getByText("Approved").className).toContain("text-success");
  });

  test("an empty state says what would be here and how to fill it", () => {
    render(
      <EmptyState icon={InboxIcon} title="Nothing waits for you" description="Questions land here.">
        <Button>Create a Project</Button>
      </EmptyState>,
    );
    expect(screen.getByText("Nothing waits for you")).toBeDefined();
    expect(screen.getByText("Questions land here.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Create a Project" })).toBeDefined();
  });
});

describe("the theme of the Owner pages", () => {
  test("follows the system until the Owner chooses, before the first paint", () => {
    prefersDark(true);
    runThemeScript();
    expect(dark()).toBe(true);

    prefersDark(true);
    localStorage.setItem(themeKey, "light");
    runThemeScript();
    expect(dark()).toBe(false);
  });

  test("follows the system as it changes while the Owner has chosen nothing", () => {
    runThemeScript();
    expect(dark()).toBe(false);
    prefersDark(true);
    expect(dark()).toBe(true);
    prefersDark(false);
    expect(dark()).toBe(false);

    localStorage.setItem(themeKey, "dark");
    prefersDark(false);
    expect(dark()).toBe(true);
  });

  test("keeps the Owner's choice for the next visits, and forgets it for the system", () => {
    chooseTheme("dark");
    expect(dark()).toBe(true);
    expect(storedChoice()).toBe("dark");
    chooseTheme("system");
    expect(dark()).toBe(false);
    expect(localStorage.getItem(themeKey)).toBeNull();
    expect(storedChoice()).toBe("system");
  });

  test("the toggle offers light, dark and system, and applies the one chosen", async () => {
    render(<ThemeToggle />);
    await userEvent.click(screen.getByRole("button", { name: "Theme" }));
    expect((await screen.findAllByRole("menuitemradio")).map((item) => item.textContent)).toEqual([
      "Light",
      "Dark",
      "System",
    ]);
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Dark" }));
    expect(dark()).toBe(true);
    expect(localStorage.getItem(themeKey)).toBe("dark");
  });
});

describe("the app shell", () => {
  const owner = { name: "Ada", email: "ada@example.test" };

  test("the navigation lists the Owner's pages, marks the current one and counts the Inbox", () => {
    render(<NavList path="/projects/prj_1/threads/thr_1" awaiting={3} operator={false} />);
    const nav = screen.getByRole("navigation", { name: "Main" });
    const links = [...nav.querySelectorAll("a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/home",
      "/inbox",
      "/projects",
      "/agents",
      "/workspaces",
    ]);
    expect(screen.getByRole("link", { name: "Inbox 3 waiting" })).toBeTruthy();
    expect(links.filter((link) => link.getAttribute("aria-current") === "page")).toEqual([
      screen.getByRole("link", { name: "Projects" }),
    ]);
  });

  test("the navigation shows no count when nothing awaits, or the API cannot say", () => {
    const { rerender } = render(<NavList path="/home" awaiting={0} operator={false} />);
    expect(screen.getByRole("link", { name: "Inbox" })).toBeTruthy();
    rerender(<NavList path="/home" awaiting={undefined} operator={false} />);
    expect(screen.getByRole("link", { name: "Inbox" })).toBeTruthy();
  });

  test("the navigation leads an Operator to the Waitlist, and marks it under /operator", () => {
    render(<NavList path="/operator/waitlist" awaiting={0} operator />);
    const link = screen.getByRole("link", { name: "Waitlist" });
    expect(link.getAttribute("href")).toBe("/operator/waitlist");
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  test("a page belongs to its destination and the paths under it, not to a name that starts alike", () => {
    expect(isCurrent("/home", "/home")).toBe(true);
    expect(isCurrent("/homework", "/home")).toBe(false);
    expect(isCurrent("/claim", "/agents", ["/claim"])).toBe(true);
    expect(isCurrent("/account/delete", "/account")).toBe(true);
  });

  test("on a phone, the menu opens the navigation and the account in a sheet, from the keyboard", async () => {
    render(<MobileNav path="/inbox" awaiting={6} operator={false} owner={owner} />);
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
    screen.getByRole("button", { name: "Open the menu, 6 waiting in your Inbox" }).focus();
    await userEvent.keyboard("{Enter}");
    const sheet = await screen.findByRole("dialog", { name: "Menu" });
    expect(sheet.querySelector('a[aria-current="page"]')?.getAttribute("href")).toBe("/inbox");
    expect(screen.getByRole("link", { name: "Inbox 6 waiting" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Ada.*ada@example\.test/ })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull());
  });

  test("a signed-in Owner lands on the page that sent them to sign in, otherwise on their home", () => {
    const origin = "https://batzar.test";
    expect(signedInPage({ origin, search: "" })).toBe("/home");
    expect(signedInPage({ origin, search: "?next=%2Fclaim%3Fattempt%3Dclk_1" })).toBe(
      "/claim?attempt=clk_1",
    );
    for (const elsewhere of [
      "https://evil.test/",
      "//evil.test/",
      `${origin}//evil.test/`,
      "/.//evil.test/",
    ]) {
      const search = `?next=${encodeURIComponent(elsewhere)}`;
      expect(signedInPage({ origin, search }), elsewhere).toBe("/home");
    }
  });

  test("a command to copy shows its text, and its button copies it and says so", async () => {
    const user = userEvent.setup();
    render(<CopyCommand command="batzar auth claim" />);
    expect(screen.getByText("batzar auth claim").tagName).toBe("CODE");
    await user.click(screen.getByRole("button", { name: "Copy the command" }));
    expect(await navigator.clipboard.readText()).toBe("batzar auth claim");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
  });
});
