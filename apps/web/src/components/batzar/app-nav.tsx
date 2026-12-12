import {
  BotIcon,
  FolderKanbanIcon,
  HouseIcon,
  InboxIcon,
  ListChecksIcon,
  MenuIcon,
  UsersIcon,
} from "lucide-react";
import type { ComponentType } from "react";
import { Wordmark } from "./wordmark.tsx";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

/**
 * The navigation of the app shell (ADR-0031, direction A): the Owner's pages, the count of items
 * awaiting them in their Inbox, and their account. The layout renders it in the sidebar without
 * JavaScript; on a phone, where the sidebar folds, `MobileNav` opens the same list in a sheet.
 */

interface Destination {
  readonly href: string;
  readonly label: string;
  readonly Icon: ComponentType<{ className?: string }>;
  /** The paths under which the page is the current one, besides `href` itself. */
  readonly under: ReadonlyArray<string>;
}

const destinations: ReadonlyArray<Destination> = [
  { href: "/home", label: "Home", Icon: HouseIcon, under: [] },
  { href: "/inbox", label: "Inbox", Icon: InboxIcon, under: ["/inbox"] },
  { href: "/projects", label: "Projects", Icon: FolderKanbanIcon, under: ["/projects"] },
  { href: "/agents", label: "Agents", Icon: BotIcon, under: ["/agents", "/claim"] },
  {
    href: "/workspaces",
    label: "Workspaces",
    Icon: UsersIcon,
    under: ["/workspaces", "/invitations"],
  },
];

/** The Operators' pages (ADR-0033), which the navigation lists for an Operator only. */
const operatorDestinations: ReadonlyArray<Destination> = [
  { href: "/operator/waitlist", label: "Waitlist", Icon: ListChecksIcon, under: ["/operator"] },
];

/** Whether the page at `path` belongs to the destination of `href` and the paths `under` it. */
export function isCurrent(path: string, href: string, under: ReadonlyArray<string> = []): boolean {
  return [href, ...under].some((root) => path === root || path.startsWith(`${root}/`));
}

/** What the navigation shows of the signed-in Owner; `undefined` where the API could not say. */
export interface NavProps {
  /** The path of the page shown, which the navigation marks as current. */
  readonly path: string;
  /** How many items await the Owner in their Inbox. */
  readonly awaiting: number | undefined;
  /** Whether the Owner is an Operator, who also gets the Operators' pages. */
  readonly operator: boolean;
  readonly owner: { readonly name: string; readonly email: string } | undefined;
}

const itemClass =
  "flex min-h-9 items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-3 focus-visible:ring-sidebar-ring/50 aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium aria-[current=page]:text-sidebar-accent-foreground";

/** The Owner's pages, the current one marked, with the Inbox's count, then an Operator's pages. */
export function NavList({ path, awaiting, operator }: Omit<NavProps, "owner">) {
  return (
    <nav aria-label="Main">
      <ul className="grid gap-0.5">
        {[...destinations, ...(operator ? operatorDestinations : [])].map(
          ({ href, label, Icon, under }) => (
            <li key={href}>
              <a
                href={href}
                className={itemClass}
                aria-current={isCurrent(path, href, under) ? "page" : undefined}
              >
                <Icon className="size-4 shrink-0" />
                {label}
                {href === "/inbox" && awaiting !== undefined && awaiting > 0 && (
                  <Badge variant="lease" className="awaiting ml-auto tabular-nums">
                    {awaiting}
                    <span className="sr-only"> waiting</span>
                  </Badge>
                )}
              </a>
            </li>
          ),
        )}
      </ul>
    </nav>
  );
}

/** The link to the Owner's account, with their name and address. */
export function AccountLink({
  path,
  owner,
  className,
}: Pick<NavProps, "path" | "owner"> & { className?: string }) {
  const initial = owner?.name.trim().charAt(0).toUpperCase() || "?";
  return (
    <a
      href="/account"
      className={cn(itemClass, "min-h-11 min-w-0 flex-1 py-1", className)}
      aria-current={isCurrent(path, "/account") ? "page" : undefined}
    >
      <span
        aria-hidden="true"
        className="grid size-7 shrink-0 place-items-center rounded-md bg-sidebar-primary text-xs font-semibold text-sidebar-primary-foreground"
      >
        {initial}
      </span>
      <span className="grid min-w-0 leading-tight">
        <span className="truncate text-sidebar-foreground">{owner?.name || "Your account"}</span>
        {owner !== undefined && <span className="truncate text-xs">{owner.email}</span>}
      </span>
    </a>
  );
}

/** The menu of a phone, where the sidebar folds: the same navigation, in a sheet from the left. */
export function MobileNav({ path, awaiting, operator, owner }: NavProps) {
  return (
    <Sheet>
      <SheetTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="relative"
            aria-label={
              awaiting !== undefined && awaiting > 0
                ? `Open the menu, ${awaiting} waiting in your Inbox`
                : "Open the menu"
            }
          />
        }
      >
        <MenuIcon />
        {awaiting !== undefined && awaiting > 0 && (
          <span
            aria-hidden="true"
            className="absolute top-1.5 right-1.5 size-2 rounded-full bg-lease ring-2 ring-background"
          />
        )}
      </SheetTrigger>
      <SheetContent side="left" className="w-72 gap-0 bg-sidebar p-3 text-sidebar-foreground">
        <SheetTitle className="sr-only">Menu</SheetTitle>
        <div className="flex h-10 items-center px-2">
          <Wordmark href="/home" />
        </div>
        <div className="mt-4">
          <NavList path={path} awaiting={awaiting} operator={operator} />
        </div>
        <div className="mt-auto border-t border-sidebar-border pt-3">
          <AccountLink path={path} owner={owner} />
        </div>
      </SheetContent>
    </Sheet>
  );
}
