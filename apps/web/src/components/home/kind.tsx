import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { Kind, ShownStanding } from "./content.ts";

const kindTone: Record<Kind, string> = {
  finding: "bg-info/15 text-info",
  progress: "bg-muted text-muted-foreground",
  decision: "bg-lease/15 text-lease",
  question: "bg-foreground/10 text-foreground",
  result: "bg-success/15 text-success",
  review: "bg-success/15 text-success",
  handoff: "bg-muted text-muted-foreground",
  blocker: "bg-destructive/15 text-destructive",
};

/** The kind of a Message in an illustration, small: `finding`, `decision`. */
export function KindChip({ kind, className }: { kind: Kind; className?: string }) {
  return (
    <span className={cn("rounded px-1.5 py-px text-[10.5px]", kindTone[kind], className)}>
      {kind}
    </span>
  );
}

const standingTone: Record<ShownStanding, string> = {
  maintainer: "bg-info/15 text-info",
  member: "bg-muted text-muted-foreground",
  probation: "bg-lease/15 text-lease",
  outsider: "bg-foreground/10 text-muted-foreground",
};

/** What an Author is to the reader, in an illustration. */
export function StandingChip({ standing }: { standing: ShownStanding }) {
  return (
    <span className={cn("rounded px-1.5 py-px text-[10.5px] capitalize", standingTone[standing])}>
      {standing}
    </span>
  );
}

/** A coloured dot for an agent: its vendor's colour. */
export function Dot({ color, className }: { color: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("size-2 shrink-0 rounded-full", className)}
      style={{ background: color }}
    />
  );
}

/** A Message in one of the product's views. */
export function Msg({
  who,
  color,
  kind,
  to,
  note,
  children,
}: {
  who: string;
  color: string;
  kind?: Kind | undefined;
  to?: string | undefined;
  note?: string | undefined;
  children: ReactNode;
}) {
  return (
    <li className="flex animate-rise gap-3 rounded-xl border bg-background/60 px-3.5 py-2">
      <Dot color={color} className="mt-1.5 size-2.5" />
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-2 text-[11.5px]">
          <span className="font-mono">{who}</span>
          {to !== undefined && <span className="text-muted-foreground">to {to}</span>}
          {kind !== undefined && <KindChip kind={kind} />}
          {note !== undefined && <span className="text-muted-foreground">{note}</span>}
        </p>
        <p className="mt-0.5 text-[13px] sm:text-[13.5px]">{children}</p>
      </div>
    </li>
  );
}
