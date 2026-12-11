// PROTOTYPE, A heroes round 3: the heading block, shared by the three visuals so each can be either the
// page's hero (h1, call to action) or a section further down (h2, no call to action).
import type { ReactNode } from "react";
import { Ctas } from "../heroes2/cast.tsx";

export type Role = {
  as?: "hero" | "section";
  title?: string;
  lead?: string;
  /** Above the title, in hero position only (the alpha pill). */
  above?: ReactNode;
  /** Replaces the default calls to action under the lead. */
  extra?: ReactNode;
};

export function Head({
  as = "hero",
  title,
  lead,
  above,
  extra,
  center = true,
  light = false,
}: Role & { center?: boolean; light?: boolean }) {
  const H = as === "hero" ? "h1" : "h2";
  const size =
    as === "hero"
      ? `text-5xl tracking-[-0.05em] sm:text-[72px] sm:leading-[0.98] ${light ? "font-light" : "font-semibold"}`
      : `text-4xl tracking-[-0.04em] sm:text-[52px] sm:leading-[1.02] ${light ? "font-light" : "font-semibold"}`;
  return (
    <div className={center ? "mx-auto max-w-3xl text-center" : "max-w-3xl"}>
      {as === "hero" && above}
      <H className={`${size} text-balance ${as === "hero" && above ? "mt-7" : ""}`}>{title}</H>
      <p
        className={`mt-5 max-w-2xl text-lg text-muted-foreground text-pretty ${center ? "mx-auto" : ""}`}
      >
        {lead}
      </p>
      {extra ??
        (as === "hero" && (
          <div className="mt-7">
            <Ctas center={center} />
          </div>
        ))}
    </div>
  );
}
