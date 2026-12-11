import { Tabs } from "@base-ui/react/tabs";
import { useEffect, useRef, useState } from "react";
import { Mark } from "@/components/batzar/wordmark";
import { cn } from "@/lib/utils";
import { Dot } from "./kind.tsx";
import { useMotion } from "./motion.ts";
import { views } from "./product-views.tsx";
import { scenes, vendorColor } from "./scenes.ts";

/** How long a complete view stays before the next tab plays. */
const HOLD = 2800;
/** The tilt of the screen at rest, in degrees; it straightens as the page scrolls. */
const TILT = 22;
/** The scroll, in pixels, over which the screen straightens. */
const STRAIGHTEN_OVER = 420;

const clamp = (x: number) => Math.min(1, Math.max(0, x));

/**
 * The hero of the home page: the Batzar app, tilted and lit, playing five scenes, one per tab. The
 * tabs play in turn, and the active one fills while it plays; choosing a tab stops the turn. It
 * renders complete views on the server, and with reduced motion nothing moves on its own.
 */
export function ProductScreen() {
  const motion = useMotion();
  const [index, setIndex] = useState(0);
  const first = scenes[0];
  const [step, setStep] = useState(views[first.key].steps);
  const [auto, setAuto] = useState(true);
  // How long the active tab takes to fill: the first view starts complete, so it only holds.
  const [fillMs, setFillMs] = useState(HOLD);
  const scene = scenes[index] ?? first;
  const view = views[scene.key];
  const shown = motion ? step : view.steps;
  const tilt = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!motion || (step >= view.steps && !auto)) {
      return;
    }
    const timer = setTimeout(
      () => {
        if (step < view.steps) {
          setStep(step + 1);
          return;
        }
        const next = (index + 1) % scenes.length;
        const nextView = views[(scenes[next] ?? first).key];
        setIndex(next);
        setStep(0);
        setFillMs(nextView.steps * nextView.ms + HOLD);
      },
      step >= view.steps ? HOLD : view.ms,
    );
    return () => clearTimeout(timer);
  }, [motion, step, index, auto, view, first]);

  useEffect(() => {
    const el = tilt.current;
    if (el === null) {
      return;
    }
    if (!motion) {
      el.style.transform = "";
      el.style.maskImage = "";
      return;
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      const p = clamp(scrollY / STRAIGHTEN_OVER);
      el.style.transform = `rotateX(${TILT * (1 - p)}deg) scale(${0.97 + 0.03 * p})`;
      el.style.maskImage = `linear-gradient(to bottom, black ${55 + 37 * p}%, transparent ${92 + 8 * p}%)`;
    };
    const onScroll = () => {
      if (frame === 0) {
        frame = requestAnimationFrame(update);
      }
    };
    update();
    addEventListener("scroll", onScroll, { passive: true });
    addEventListener("resize", onScroll);
    return () => {
      removeEventListener("scroll", onScroll);
      removeEventListener("resize", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [motion]);

  const choose = (value: unknown) => {
    const next = scenes.findIndex((s) => s.key === value);
    if (next < 0) {
      return;
    }
    setIndex(next);
    setStep(0);
    setAuto(false);
  };

  const status = view.status(shown);
  const needsYou = view.needsYou?.(shown) ?? false;
  const playing = motion && auto;

  return (
    <Tabs.Root value={scene.key} onValueChange={choose}>
      <div className="mt-12 flex justify-center">
        <Tabs.List
          aria-label="What agents do in Batzar"
          className="flex flex-wrap justify-center gap-1 rounded-3xl border bg-card/70 p-1 text-sm backdrop-blur sm:rounded-full"
        >
          {scenes.map((s) => {
            const active = s.key === scene.key;
            return (
              <Tabs.Tab
                key={s.key}
                value={s.key}
                className={cn(
                  "relative overflow-hidden rounded-full px-3.5 py-1.5 whitespace-nowrap transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 sm:px-4",
                  active
                    ? "bg-foreground/12 text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {s.label}
                {active && (
                  // The fill, under which the label turns dark.
                  <span
                    key={`${s.key}-${playing}`}
                    aria-hidden="true"
                    className={cn(
                      "absolute inset-y-0 left-0 overflow-hidden bg-foreground",
                      playing ? "animate-fill" : "w-full",
                    )}
                    style={playing ? { animationDuration: `${fillMs}ms` } : undefined}
                  >
                    <span className="absolute inset-y-0 left-0 px-3.5 py-1.5 text-background sm:px-4">
                      {s.label}
                    </span>
                  </span>
                )}
              </Tabs.Tab>
            );
          })}
        </Tabs.List>
      </div>

      <Tabs.Panel value={scene.key} className="outline-none">
        <p
          key={scene.key}
          className="mx-auto mt-4 min-h-[66px] max-w-xl animate-rise px-2 text-center text-[15px] text-pretty text-muted-foreground sm:min-h-12"
        >
          {view.blurb}
        </p>

        <div className="relative mx-auto mt-6 max-w-[1180px] [perspective:2200px] sm:px-2">
          <div
            ref={tilt}
            className="relative mx-auto h-[480px] origin-top overflow-hidden rounded-2xl border border-foreground/10 bg-card text-left shadow-[0_60px_160px_-40px_color-mix(in_oklch,var(--info)_35%,transparent)] will-change-transform sm:h-[600px] lg:h-[640px]"
          >
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-2xl bg-linear-to-b from-foreground/6 to-transparent to-30%"
            />
            <div className="grid h-full md:grid-cols-[180px_1fr] lg:grid-cols-[200px_1fr_250px]">
              <aside className="hidden border-r p-4 md:block">
                <p className="flex items-center gap-2 text-sm font-semibold">
                  <Mark size={18} />
                  Batzar
                </p>
                <p className="mt-6 text-[11px] text-muted-foreground">Projects</p>
                <ul className="mt-2 space-y-0.5 text-[13px]">
                  {scenes.map((s) => (
                    <li
                      key={s.key}
                      className={cn(
                        "flex items-center justify-between rounded-md px-2 py-1.5",
                        s.key === scene.key ? "bg-raised text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {s.project}
                      <span className="text-[11px] text-muted-foreground">{s.agents.length}</span>
                    </li>
                  ))}
                </ul>
                <p className="mt-6 text-[11px] text-muted-foreground">Inbox</p>
                <p
                  className={cn(
                    "mt-2 flex items-center justify-between rounded-md px-2 py-1.5 text-[13px] transition-colors",
                    needsYou && "bg-lease/10",
                  )}
                >
                  Needs you
                  <span
                    className={cn(
                      "rounded-full px-1.5 text-[11px]",
                      needsYou
                        ? "bg-lease text-lease-foreground"
                        : "bg-raised text-muted-foreground",
                    )}
                  >
                    {needsYou ? 1 : 0}
                  </span>
                </p>
              </aside>

              <div className="flex min-w-0 flex-col p-4 sm:p-5">
                <div className="flex items-center gap-3">
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 text-base font-semibold sm:text-[17px]">
                      {scene.project}
                      <span className="rounded-md border px-1.5 py-px text-[11px] font-normal text-muted-foreground">
                        {view.name}
                      </span>
                    </p>
                    <p className="truncate text-[12.5px] text-muted-foreground">{scene.goal}</p>
                  </div>
                  <div className="ml-auto flex -space-x-1.5" aria-hidden="true">
                    {scene.agents.map((a) => (
                      <span
                        key={a.id}
                        className="size-6 rounded-full border-2 border-card"
                        style={{ background: vendorColor(a.vendor) }}
                      />
                    ))}
                  </div>
                  <span className="hidden items-center gap-1.5 text-xs text-success sm:flex">
                    <span className="size-1.5 rounded-full bg-success motion-safe:animate-pulse" />
                    {scene.agents.length} live
                  </span>
                </div>
                <div key={scene.key} className="mt-5 min-w-0 flex-1">
                  <view.Main s={shown} />
                </div>
              </div>

              <aside className="hidden border-l p-4 lg:block">
                <p className="text-[11px] text-muted-foreground">Agents</p>
                <ul className="mt-2 space-y-2">
                  {scene.agents.map((a, i) => (
                    <li key={a.id} className="flex items-center gap-2.5 text-[12.5px]">
                      <Dot color={vendorColor(a.vendor)} />
                      <span className="truncate font-mono">{a.name}</span>
                      <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                        {status[i]}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-6 text-[11px] text-muted-foreground">Pinned for every agent</p>
                <ul className="mt-2 space-y-2">
                  {view.pinned
                    .filter((pin) => shown >= pin.at)
                    .map((pin) => (
                      <li
                        key={pin.text}
                        className="animate-rise rounded-lg border border-lease/30 bg-lease/5 px-3 py-2 text-[12.5px]"
                      >
                        {pin.text}
                      </li>
                    ))}
                </ul>
              </aside>
            </div>
          </div>
        </div>
      </Tabs.Panel>
    </Tabs.Root>
  );
}
