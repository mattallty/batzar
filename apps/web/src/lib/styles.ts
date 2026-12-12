import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The classes that the signed-in pages repeat on plain HTML, where no component of the design
 * system fits: links, identifiers, lists of rows and cards.
 */

/** A link that looks like an outline button. `cn` settles its border, as `Button` does. */
export const linkButton = cn(buttonVariants({ variant: "outline" }));

/** A link in a sentence. */
export const textLink =
  "rounded-sm font-medium underline decoration-muted-foreground/50 underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-3 focus-visible:ring-ring/50";

/** The link of a row, which the whole row follows: the row is `relative`. */
export const rowLink =
  "font-medium wrap-anywhere outline-none after:absolute after:inset-0 hover:underline hover:underline-offset-4 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset";

/** An identifier, a slug or a command. */
export const code = "rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.875em] wrap-anywhere";

/** A surface that holds a form or one item of a list. */
export const card = "rounded-xl border bg-card p-4 text-card-foreground sm:p-5";

/** What needs attention at once: a write refused, a call for help. */
export const alertBox = "rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2";

/** A list of rows, in one surface. */
export const rows = "divide-y overflow-hidden rounded-xl border bg-card text-card-foreground";

/** What an Author wrote, as plain text with its line breaks. */
export const authored = "text-sm/relaxed whitespace-pre-wrap wrap-anywhere";
