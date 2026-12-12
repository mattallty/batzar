import type { ComponentProps, ReactNode } from "react";
import { useState } from "react";
import { BusyButton } from "./busy-button.tsx";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";

/**
 * What an action came to: nothing once it is done and the page is on its way to show it, the error
 * that stopped it, or, once it is done, a notice to read before the page reloads.
 */
export type Outcome = undefined | { readonly error: string } | { readonly notice: string };

/** The outcome of a change that answers the message of its refusal, or nothing once it is done. */
export async function outcomeOf(changed: Promise<string | undefined>): Promise<Outcome> {
  const error = await changed;
  return error === undefined ? undefined : { error };
}

/**
 * A button that opens what its action needs before it runs: the fields of a form, or only what
 * confirming does. The dialog stays open while the action runs and when it is refused, with what
 * was typed and why.
 */
export function ActionDialog({
  trigger,
  title,
  description,
  submit,
  destructive = false,
  onSubmit,
  children,
}: {
  /** The button that opens the dialog: its text, and its name where the text alone is ambiguous. */
  trigger: ComponentProps<typeof Button>;
  title: string;
  description: ReactNode;
  /** The text of the button that runs the action. */
  submit: string;
  destructive?: boolean;
  onSubmit: (form: FormData) => Promise<Outcome>;
  /** The fields of the form, if any. */
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>();

  async function run(form: FormData): Promise<void> {
    setBusy(true);
    setOutcome(undefined);
    const reached = await onSubmit(form);
    // Done: the page reloads, and the action cannot run again meanwhile.
    if (reached !== undefined) {
      setOutcome(reached);
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) {
          return;
        }
        // The action was done, with something to read first: the page now shows what it changed.
        if (outcome !== undefined && "notice" in outcome) {
          window.location.reload();
          return;
        }
        setOutcome(undefined);
        setOpen(next);
      }}
    >
      <DialogTrigger render={<Button variant="outline" size="sm" {...trigger} />} />
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-md"
      >
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) {
              void run(new FormData(event.currentTarget));
            }
          }}
        >
          <DialogHeader>
            <DialogTitle className="leading-snug wrap-anywhere">{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {outcome !== undefined && "notice" in outcome ? (
            <>
              <p role="status">{outcome.notice}</p>
              <DialogFooter>
                <DialogClose render={<Button variant="outline" />}>Close</DialogClose>
              </DialogFooter>
            </>
          ) : (
            <>
              {children}
              {outcome === undefined ? null : <FieldError>{outcome.error}</FieldError>}
              <DialogFooter>
                <DialogClose render={<BusyButton variant="outline" busy={busy} />}>
                  Cancel
                </DialogClose>
                <BusyButton
                  type="submit"
                  variant={destructive ? "destructive" : "default"}
                  busy={busy}
                >
                  {submit}
                </BusyButton>
              </DialogFooter>
            </>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
