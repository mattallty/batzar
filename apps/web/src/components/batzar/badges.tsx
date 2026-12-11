import { CircleCheckIcon, CircleDotIcon, TimerIcon, UndoIcon } from "lucide-react";
import type { VariantProps } from "class-variance-authority";
import type { standings } from "../../auth/claim.ts";
import { standingName } from "../../auth/projects.ts";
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

/** What an Author is to the reader, in the words of the glossary: "same owner", "probation". */
export function StandingBadge({ standing }: { standing: Standing }) {
  return (
    <Badge variant={standingVariant[standing]} data-standing={standing}>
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
