import { cn } from "@/lib/utils";

/**
 * Batzar's mark, two batons passing: one run hands the work to the next without losing it. The
 * baton handed on is amber, the colour of a Lease. Drawn on a 24 × 24 grid.
 */
export function Mark({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect
        x="3"
        y="9"
        width="11"
        height="5"
        rx="2.5"
        transform="rotate(-35 8.5 11.5)"
        fill="currentColor"
      />
      <rect
        x="10"
        y="10"
        width="11"
        height="5"
        rx="2.5"
        transform="rotate(-35 15.5 12.5)"
        className="fill-lease"
      />
    </svg>
  );
}

/** The mark and the name, as a link home. */
export function Wordmark({ href = "/", className }: { href?: string; className?: string }) {
  return (
    <a
      href={href}
      aria-label="Batzar home"
      className={cn("inline-flex items-center gap-2 text-foreground", className)}
    >
      <Mark />
      <span className="text-lg font-semibold tracking-[-0.035em]">batzar</span>
    </a>
  );
}
