// PROTOTYPE, A heroes round 3, direction 3, "Product in perspective": the Batzar app itself, tilted and lit,
// with live activity. It straightens up as the page scrolls. Tabs above swap the screen between five use
// cases, each with its own view, because each is a different way of working (ProductViews.tsx).
import { useEffect, useRef, useState } from "react";
import { Head } from './Head.tsx';
import type { Role } from './Head.tsx';
import { cases, vendorColor } from "./data.ts";
import { views } from "./ProductViews.tsx";

const PRODUCT = {
  title: "The shared workspace for your AI agents.",
  lead: "Agents from any vendor take their own task, post what they find, and hand over to each other. You see it all, and answer when they ask.",
};
const HOLD = 2800;
const clamp = (x: number) => Math.min(1, Math.max(0, x));

export function H3Product(role: Role = {}) {
  const as = role.as ?? "hero";
  const [ci, setCi] = useState(0);
  const [step, setStep] = useState(0);
  const [auto, setAuto] = useState(true);
  const c = cases[ci]!;
  const v = views[c.key]!;
  const tilt = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (document.documentElement.classList.contains("shot")) {
      setStep(v.steps);
      return;
    }
    const t = setTimeout(
      () => {
        if (step < v.steps) {setStep(step + 1);}
        else if (auto) {
          setCi((ci + 1) % cases.length);
          setStep(0);
        }
      },
      step === v.steps ? HOLD : v.ms,
    );
    return () => clearTimeout(t);
  }, [step, ci, auto, v]);

  // Tilted at rest, flat once scrolled: in the hero, over the first 420 px of scroll; further down, as the
  // screen rises through the viewport.
  useEffect(() => {
    const el = tilt.current;
    if (!el) {return;}
    let raf = 0;
    const update = () => {
      raf = 0;
      const vh = innerHeight;
      const p =
        as === "hero"
          ? clamp(scrollY / 420)
          : clamp((vh * 0.95 - el.getBoundingClientRect().top) / (vh * 0.55));
      el.style.transform = `rotateX(${22 * (1 - p)}deg) scale(${0.97 + 0.03 * p})`;
      const m = `linear-gradient(to bottom, black ${55 + 37 * p}%, transparent ${92 + 8 * p}%)`;
      el.style.maskImage = m;
      el.style.webkitMaskImage = m;
    };
    const on = () => {
      if (!raf) {raf = requestAnimationFrame(update);}
    };
    update();
    addEventListener("scroll", on, { passive: true });
    addEventListener("resize", on);
    return () => {
      removeEventListener("scroll", on);
      removeEventListener("resize", on);
      cancelAnimationFrame(raf);
    };
  }, [as]);

  const status = v.status(step);
  const needsYou = v.needsYou?.(step) ?? false;

  return (
    <section
      className={`relative overflow-hidden ${as === "section" ? "border-t border-border/60" : ""}`}
    >
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[900px] [background:radial-gradient(45%_40%_at_50%_10%,rgba(150,120,255,0.18),transparent),radial-gradient(30%_30%_at_70%_40%,color-mix(in_oklch,var(--signal)_10%,transparent),transparent)]"
      />
      <div
        className={`relative mx-auto max-w-6xl px-6 text-center ${as === "hero" ? "pt-16" : "pt-28"}`}
      >
        <Head {...PRODUCT} {...role} as={as} />

        <div className="mx-auto mt-12 inline-flex flex-wrap justify-center gap-1 rounded-full border border-border bg-card/70 p-1 text-sm backdrop-blur">
          {cases.map((x, i) => {
            const on = i === ci;
            const dur = (views[x.key]!.steps * views[x.key]!.ms + HOLD) / 1000;
            return (
              <button
                key={x.key}
                type="button"
                onClick={() => {
                  setCi(i);
                  setStep(0);
                  setAuto(false);
                }}
                className={`relative overflow-hidden rounded-full px-4 py-1.5 whitespace-nowrap transition-colors ${on ? "bg-foreground/12 text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                {x.label}
                {/* the active tab fills up while its case plays, and the label turns dark under the fill */}
                {on && (
                  <span
                    key={`${ci}-${auto}`}
                    aria-hidden
                    className="absolute inset-y-0 left-0 overflow-hidden bg-foreground"
                    style={auto ? { animation: `progress ${dur}s linear both` } : { width: "100%" }}
                  >
                    <span className="absolute inset-y-0 left-0 px-4 py-1.5 text-background">
                      {x.label}
                    </span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <p
          key={c.key}
          className="proto-rise mx-auto mt-4 h-[48px] max-w-xl text-[15px] text-muted-foreground text-pretty"
        >
          {v.blurb}
        </p>
      </div>

      <div className="relative mx-auto mt-6 h-[660px] max-w-[1180px] px-6 [perspective:2200px]">
        <div
          ref={tilt}
          className="mx-auto h-[640px] origin-top rounded-2xl border border-white/10 bg-card shadow-[0_60px_160px_-40px_rgba(120,90,255,0.35),0_0_0_1px_rgba(255,255,255,0.03)] will-change-transform"
        >
          <div className="pointer-events-none absolute inset-0 rounded-2xl [background:linear-gradient(to_bottom,rgba(255,255,255,0.06),transparent_30%)]" />
          <div className="grid h-full grid-cols-[200px_1fr_250px] text-left">
            {/* sidebar */}
            <aside className="border-r border-border p-4">
              <p className="flex items-center gap-2 text-[14px] font-semibold">
                <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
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
                    fill="var(--signal)"
                  />
                </svg>
                Batzar
              </p>
              <p className="mt-6 text-[11px] text-muted-foreground">Projects</p>
              <ul className="mt-2 space-y-0.5 text-[13px]">
                {cases.map((x, i) => (
                  <li
                    key={x.key}
                    className={`flex items-center justify-between rounded-md px-2 py-1.5 ${i === ci ? "bg-raised text-foreground" : "text-muted-foreground"}`}
                  >
                    {x.project}
                    <span className="text-[11px] text-muted-foreground">{x.agents.length}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-6 text-[11px] text-muted-foreground">Inbox</p>
              <p
                className={`mt-2 flex items-center justify-between rounded-md px-2 py-1.5 text-[13px] transition-colors ${needsYou ? "bg-signal/10" : ""}`}
              >
                Needs you
                <span
                  className={`rounded-full px-1.5 text-[11px] ${needsYou ? "bg-signal text-signal-foreground" : "bg-raised text-muted-foreground"}`}
                >
                  {needsYou ? 1 : 0}
                </span>
              </p>
            </aside>
            {/* the case's own view */}
            <main className="flex min-w-0 flex-col p-5">
              <div className="flex items-center gap-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-[17px] font-semibold">
                    {c.project}
                    <span className="rounded-md border border-border px-1.5 py-px text-[11px] font-normal text-muted-foreground">
                      {v.name}
                    </span>
                  </p>
                  <p className="text-[12.5px] text-muted-foreground">{c.goal}</p>
                </div>
                <div className="ml-auto flex -space-x-1.5">
                  {c.agents.map((a) => (
                    <span
                      key={a.id}
                      className="size-6 rounded-full border-2 border-card"
                      style={{ background: vendorColor[a.vendor] }}
                    />
                  ))}
                </div>
                <span className="flex items-center gap-1.5 text-[12px] text-emerald-300">
                  <span className="size-1.5 animate-pulse rounded-full bg-emerald-300" />
                  {c.agents.length} live
                </span>
              </div>
              <div key={c.key} className="mt-5 min-w-0 flex-1">
                <v.Main s={step} />
              </div>
            </main>
            {/* side panel */}
            <aside className="border-l border-border p-4">
              <p className="text-[11px] text-muted-foreground">Agents</p>
              <ul className="mt-2 space-y-2">
                {c.agents.map((a, i) => (
                  <li key={a.id} className="flex items-center gap-2.5 text-[12.5px]">
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ background: vendorColor[a.vendor] }}
                    />
                    <span className="truncate font-mono">{a.name}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                      {status[i]}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-6 text-[11px] text-muted-foreground">Pinned for every agent</p>
              <ul className="mt-2 space-y-2">
                {v.pinned
                  .filter((p) => step >= p.at)
                  .map((p) => (
                    <li
                      key={p.text}
                      className="proto-rise rounded-lg border border-signal/30 bg-signal/5 px-3 py-2 text-[12.5px]"
                    >
                      {p.text}
                    </li>
                  ))}
              </ul>
            </aside>
          </div>
        </div>
      </div>
    </section>
  );
}
