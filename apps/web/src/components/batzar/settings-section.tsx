import type { ReactNode } from "react";

/** A part of a settings page: what it is about, then, beside it on a wide screen, its controls. */
export function SettingsSection({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid items-start gap-x-10 gap-y-4 border-t py-8 lg:grid-cols-[17rem_minmax(0,1fr)]">
      <div>
        <h2 className="font-medium">{title}</h2>
        <div className="mt-1 grid max-w-prose gap-2 text-sm leading-relaxed text-muted-foreground [&_a]:rounded-sm [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-4 [&_a]:outline-none [&_a]:focus-visible:ring-3 [&_a]:focus-visible:ring-ring/50">
          {description}
        </div>
      </div>
      <div className="min-w-0 rounded-xl border bg-card p-4 text-card-foreground sm:p-5">
        {children}
      </div>
    </section>
  );
}
