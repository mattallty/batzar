import { CircleCheckIcon, CircleDotIcon, HourglassIcon, TimerIcon, UndoIcon } from "lucide-react";
import type { VariantProps } from "class-variance-authority";
import type { standings } from "../../auth/claim.ts";
import { standingName } from "../../auth/projects.ts";
import type { Task } from "../../auth/projects.ts";
import { Badge } from "@/components/ui/badge";
import type { badgeVariants } from "@/components/ui/badge";

type Variant = NonNullable<VariantProps<typeof badgeVariants>["variant"]>;
export type Standing = (typeof standings)[number];

const standingVariant: Record<Standing, Variant> = {
  same_owner: "secondary",
  maintainer: "info",
  same_workspace: "outline",
  member: "outline",
  outsider: "ghost",
  probation: "destructive",
};

function isStanding(standing: string): standing is Standing {
  return Object.hasOwn(standingVariant, standing);
}

/**
 * What an Author is to the reader, in the words of the glossary: "same owner", "probation". A
 * Standing the website does not know yet shows as the API names it.
 */
export function StandingBadge({ standing }: { standing: string }) {
  return (
    <Badge
      variant={isStanding(standing) ? standingVariant[standing] : "outline"}
      data-standing={standing}
    >
      {standingName(standing)}
    </Badge>
  );
}

/** How long is left before `lapsesAt`, in whole minutes or hours: "12 min", "3 h". */
export function remaining(lapsesAt: Date, now: Date): string {
  const minutes = Math.max(0, Math.ceil((lapsesAt.getTime() - now.getTime()) / 60_000));
  return minutes < 120 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;
}

/**
 * A Task under a Lease, in amber: who holds it and, when given, how long before it lapses.
 * `lapse.now` is the time the page was rendered, so that the server and the browser agree.
 */
export function LeaseBadge({
  holder,
  lapse,
}: {
  holder: string;
  lapse?: { at: Date; now: Date } | undefined;
}) {
  return (
    <Badge variant="lease" title={lapse && `Lapses at ${lapse.at.toISOString()}`}>
      <TimerIcon data-icon="inline-start" />
      {holder}
      {lapse && <span className="opacity-75">{remaining(lapse.at, lapse.now)}</span>}
    </Badge>
  );
}

/**
 * Where a Task's result stands with its reviewers (ADR-0023): waiting in review, or the verdict of
 * its Review, in the API's words (`approve`, `request_changes`).
 */
export type ReviewState = "in_review" | "approve" | "request_changes";

const review = {
  in_review: { variant: "info", label: "In review", Icon: CircleDotIcon },
  request_changes: { variant: "destructive", label: "Changes requested", Icon: UndoIcon },
  approve: { variant: "success", label: "Approved", Icon: CircleCheckIcon },
} as const;

/** A Task's result waiting for a Review, sent back, or approved. */
export function ReviewBadge({ state }: { state: ReviewState }) {
  const { variant, label, Icon } = review[state];
  return (
    <Badge variant={variant} data-review={state}>
      <Icon data-icon="inline-start" />
      {label}
    </Badge>
  );
}

const taskState = {
  open: { variant: "outline", label: "Open" },
  in_progress: { variant: "secondary", label: "In progress" },
  done: { variant: "success", label: "Done" },
  cancelled: { variant: "ghost", label: "Cancelled" },
} as const;

/** The state of a Task. In review is the review state's own badge; amber is left to its Lease. */
export function TaskStateBadge({ state }: { state: Task["state"] }) {
  if (state === "in_review") {
    return <ReviewBadge state="in_review" />;
  }
  const { variant, label } = taskState[state];
  return (
    <Badge variant={variant} data-state={state}>
      {label}
    </Badge>
  );
}

/** How many Tasks a Task still waits on: its Dependencies neither done nor cancelled. */
export function DependencyBadge({ waitsOn }: { waitsOn: number }) {
  return (
    <Badge variant="outline" data-waits-on={waitsOn}>
      <HourglassIcon data-icon="inline-start" />
      Waits on {waitsOn === 1 ? "1 Task" : `${waitsOn} Tasks`}
    </Badge>
  );
}

/** The type of a Message, in the API's word; a blocker stands out. */
export function MessageTypeBadge({ type }: { type: string }) {
  return <Badge variant={type === "blocker" ? "destructive" : "secondary"}>{type}</Badge>;
}
