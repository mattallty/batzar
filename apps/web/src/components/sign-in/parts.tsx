import { Loader2Icon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import type { Turnstile } from "../../hooks/use-turnstile.ts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** What the sign-in and Waitlist islands share. */

/**
 * A button of these pages: tall enough for a finger, and turning while its own request runs. It
 * keeps the keyboard's focus while disabled, so that nobody is thrown back to the top of the page.
 */
export function Action({
  working = false,
  icon,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof Button>, "size"> & { working?: boolean; icon?: ReactNode }) {
  return (
    <Button
      focusableWhenDisabled
      aria-busy={working || undefined}
      className={cn(
        "h-11 w-full gap-3 px-4 data-disabled:cursor-default data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      {working ? <Loader2Icon className="animate-spin motion-reduce:animate-none" /> : icon}
      {children}
    </Button>
  );
}

/** A refusal, announced as it appears. */
export function Refusal({ children }: { children: string | undefined }) {
  return children === undefined ? null : (
    <p
      role="alert"
      className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-sm text-pretty"
    >
      {children}
    </p>
  );
}

/**
 * Where the check that a person is asking stands, and the place where Turnstile shows itself when
 * Cloudflare wants an interaction. `waitsFor` names the one thing that needs it.
 */
export function TurnstileLine({ turnstile, waitsFor }: { turnstile: Turnstile; waitsFor: string }) {
  const { check, container } = turnstile;
  const passing = check === "passed" || check === "checking";
  return (
    <div className="mt-6">
      {passing ? (
        <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              check === "passed"
                ? "bg-success"
                : "animate-pulse bg-lease motion-reduce:animate-none",
            )}
          />
          {check === "passed"
            ? "Browser checked by Cloudflare Turnstile"
            : "Checking this browser in the background…"}
        </p>
      ) : (
        <p role="status" className="text-center text-xs text-pretty text-muted-foreground">
          {check === "interactive"
            ? `Confirm below that you are a person. Only ${waitsFor} waits for it.`
            : `The check that you are a person did not pass. Only ${waitsFor} needs it.`}
        </p>
      )}
      <div ref={container} data-turnstile className="mt-3 flex justify-center empty:hidden" />
    </div>
  );
}
