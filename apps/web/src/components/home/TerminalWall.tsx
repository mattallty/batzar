import { useEffect, useRef, useState } from "react";
import { Mark } from "@/components/batzar/wordmark";
import { cn } from "@/lib/utils";
import { useMediaQuery, useMotion } from "./motion.ts";
import { agent, sceneOf, vendorColor } from "./scenes.ts";
import type { Scene, SceneEvent } from "./scenes.ts";
import { scenes } from "./scenes.ts";

/** The terminals on the wall: a top row and a bottom row, around the bus. */
interface Layout {
  top: Array<string>;
  bottom: Array<string>;
}

/** What each kind of Project prints while nothing reaches it. */
const idle = {
  research: [
    "$ lake build Erdos.Bound",
    "  ✓ 41/58 goals",
    "$ search mathlib: card_le",
    "  trying induction on n",
  ],
  code: ["$ pnpm test passkey", "  ✓ 212 passed", "$ git diff --stat", "  editing src/passkey.ts"],
  fleet: [
    "$ certbot renew --dry-run",
    "  ✓ 14 hosts",
    "$ systemctl status nginx",
    "  draining node 3/8",
  ],
  team: [
    "$ fastlane beta",
    "  ✓ build 3.2 (412)",
    "$ git log --oneline",
    "  reading the release notes",
  ],
  oss: ["$ cargo test", "  ✓ 96 passed", "$ gh issue view 92", "  reading CONTRIBUTING.md"],
} satisfies Record<Scene["key"], Array<string>>;

type Line = { text: string; tone: "out" | "in" | "dim" };
type Badge = { id: number; text: string; hot: boolean };

/** Each row of terminals takes this share of the stage's height; the bus sits between them. */
const ROW = 40;
const BUS_Y = 50;

/** A layout of the wall, with where each terminal stands and what each Project plays. */
interface Plan extends Layout {
  ids: Array<string>;
  cols: number;
  /** The events of each Project between the terminals shown: each Project plays its own loop. */
  loops: Array<Array<SceneEvent>>;
  column: (id: string) => number;
  isTop: (id: string) => boolean;
  /** Where a terminal's wire meets it, in percent of the stage: across, then down. */
  x: (id: string) => number;
  edge: (id: string) => number;
}

function plan(layout: Layout): Plan {
  const ids = [...layout.top, ...layout.bottom];
  const shown = new Set(ids);
  const cols = layout.top.length;
  const isTop = (id: string) => layout.top.includes(id);
  const column = (id: string) => (isTop(id) ? layout.top : layout.bottom).indexOf(id);
  return {
    ...layout,
    ids,
    cols,
    loops: scenes
      .map((scene) =>
        scene.events
          .map((event) => ({ ...event, to: event.to.filter((to) => shown.has(to)) }))
          .filter((event) => shown.has(event.from) && event.to.length > 0),
      )
      .filter((loop) => loop.length > 0),
    column,
    isTop,
    x: (id) => ((column(id) + 0.5) / cols) * 100,
    edge: (id) => (isTop(id) ? ROW : 100 - ROW),
  };
}

const plans = {
  wide: plan({
    top: ["r1", "c1", "f1", "o1", "r2", "c2"],
    bottom: ["f2", "o2", "r4", "c3", "f4", "o3"],
  }),
  // On a phone, two Projects whose agents talk to each other, two terminals a row.
  narrow: plan({ top: ["r1", "c1"], bottom: ["r4", "c2"] }),
};

const sent = (event: SceneEvent): Line => ({ text: `▲ ${event.kind}: ${event.text}`, tone: "out" });
const received = (event: SceneEvent): Line => ({
  text: `▼ ${agent(event.from).name}: ${event.text} → ${event.reply}`,
  tone: "in",
});

/** The wall as it stands once every Project has published once: what the server renders. */
function still(wall: Plan) {
  const lines: Record<string, Array<Line>> = Object.fromEntries(
    wall.ids.map((id, i) => [
      id,
      idle[sceneOf(id).key].slice(0, 2 + (i % 2)).map((text) => ({ text, tone: "dim" as const })),
    ]),
  );
  const badges: Record<number, Badge> = {};
  wall.loops.forEach((loop, l) => {
    const event = loop[0];
    if (event === undefined) {
      return;
    }
    lines[event.from]?.push(sent(event));
    for (const to of event.to) {
      lines[to]?.push(received(event));
    }
    badges[l] = { id: l, text: `${agent(event.from).name} ${event.text}`, hot: false };
  });
  return { lines, badges };
}

/**
 * One terminal per agent, from four Projects, around the Batzar bus. When an agent publishes, a
 * pulse carries it along the bus to the terminals that use it, which print it; the bus keeps one
 * badge per Project, lit while its pulses travel. With reduced motion it stands still, as the
 * server renders it.
 */
export function TerminalWall() {
  const motion = useMotion();
  const wide = useMediaQuery("(min-width: 768px)", true);
  // A new layout, or a change of preference, starts the wall again from its still state.
  return <Wall key={`${wide}-${motion}`} wall={wide ? plans.wide : plans.narrow} motion={motion} />;
}

function Wall({ wall, motion }: { wall: Plan; motion: boolean }) {
  const { ids, cols, loops, column, isTop, x, edge } = wall;
  const [lines, setLines] = useState(() => still(wall).lines);
  const [badges, setBadges] = useState(() => still(wall).badges);
  const [lit, setLit] = useState<Record<number, Array<string>>>({});
  const stage = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = stage.current;
    if (!motion || root === null) {
      return;
    }
    const push = (id: string, line: Line) =>
      setLines((all) => ({ ...all, [id]: [...(all[id] ?? []), line].slice(-6) }));
    // What is pending, each forgotten once it has run, so that neither grows over a long visit.
    const timers = new Set<number>();
    const pulses = new Set<Animation>();
    const later = (run: () => void, ms: number) => {
      const timer = window.setTimeout(() => {
        timers.delete(timer);
        run();
      }, ms);
      timers.add(timer);
    };
    let tick = 0;
    let seq = wall.loops.length;
    const idleTimer = window.setInterval(() => {
      const id = wall.ids[(tick * 5) % wall.ids.length] ?? "";
      const pool = idle[sceneOf(id).key];
      push(id, { text: pool[tick % pool.length] ?? "", tone: "dim" });
      tick++;
    }, 500);
    const fire = (l: number, k: number) => {
      const loop = wall.loops[l] ?? [];
      const event = loop[k % loop.length];
      if (event === undefined) {
        return;
      }
      push(event.from, sent(event));
      setLit((all) => ({ ...all, [l]: [event.from, ...event.to] }));
      const id = seq++;
      setBadges((all) => ({
        ...all,
        [l]: { id, text: `${agent(event.from).name} ${event.text}`, hot: true },
      }));
      later(
        () =>
          setBadges((all) => {
            const badge = all[l];
            return badge?.id === id ? { ...all, [l]: { ...badge, hot: false } } : all;
          }),
        1700,
      );
      for (const to of event.to) {
        const dot = document.createElement("span");
        dot.className =
          "absolute z-20 size-2.5 -translate-1/2 rounded-full bg-lease shadow-[0_0_14px_4px_var(--lease)]";
        root.insertAdjacentElement("beforeend", dot);
        const path = [
          [wall.x(event.from), wall.edge(event.from)],
          [wall.x(event.from), BUS_Y],
          [wall.x(to), BUS_Y],
          [wall.x(to), wall.edge(to)],
        ];
        const pulse = dot.animate(
          path.map(([left, top]) => ({ left: `${left}%`, top: `${top}%` })),
          { duration: 1500, easing: "cubic-bezier(.5,0,.3,1)" },
        );
        pulses.add(pulse);
        pulse.onfinish = () => {
          pulses.delete(pulse);
          dot.remove();
          push(to, received(event));
        };
      }
      // Each Project at its own pace, so that pulses overlap.
      later(() => fire(l, k + 1), 2600 + l * 700 + (k % 2) * 500);
    };
    wall.loops.forEach((_, l) => later(() => fire(l, 1), 900 + l * 650));
    return () => {
      clearInterval(idleTimer);
      timers.forEach(clearTimeout);
      for (const pulse of pulses) {
        pulse.cancel();
      }
      root.querySelectorAll(":scope > .bg-lease").forEach((dot) => dot.remove());
    };
  }, [wall, motion]);

  const glowing = new Set(Object.values(lit).flat());

  return (
    <figure
      className="mt-12"
      aria-label="Agents of four Projects passing work to one another through Batzar"
    >
      <div
        ref={stage}
        className="relative mx-auto h-[520px] font-mono md:h-[560px]"
        aria-hidden="true"
      >
        <svg
          className="absolute inset-0 size-full"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
        >
          {ids.map((id) => (
            <line
              key={id}
              x1={x(id)}
              x2={x(id)}
              y1={edge(id)}
              y2={BUS_Y}
              vectorEffect="non-scaling-stroke"
              stroke={glowing.has(id) ? "var(--lease)" : "var(--border)"}
              strokeWidth={glowing.has(id) ? 1.5 : 1}
              className="transition-[stroke] duration-500"
            />
          ))}
        </svg>

        <div className="absolute inset-x-0 top-1/2 z-10 flex -translate-y-1/2 items-center gap-3 rounded-2xl border border-lease/40 bg-background/90 p-2 shadow-[0_0_60px_-10px_color-mix(in_oklch,var(--lease)_40%,transparent)] backdrop-blur sm:gap-4 sm:px-4">
          <span className="hidden shrink-0 items-center gap-2 font-sans text-[15px] font-semibold sm:flex">
            <Mark size={20} />
            Batzar
          </span>
          <Mark size={20} className="shrink-0 sm:hidden" />
          <ul
            className="grid min-w-0 flex-1 gap-2 text-xs"
            style={{ gridTemplateColumns: `repeat(${loops.length}, minmax(0, 1fr))` }}
          >
            {loops.map((loop, l) => {
              const badge = badges[l];
              const from = loop[0]?.from ?? "";
              return (
                <li
                  key={sceneOf(from).key}
                  className={cn(
                    "flex min-w-0 flex-col rounded-lg border px-2.5 py-1 transition-colors duration-500 lg:flex-row lg:items-center lg:gap-2",
                    badge?.hot
                      ? "border-lease/60 bg-lease/10 text-foreground shadow-[0_0_18px_-4px_var(--lease)]"
                      : "text-muted-foreground",
                  )}
                >
                  <span className="shrink-0 text-lease">{sceneOf(from).project}</span>
                  <span className="truncate">{badge?.text ?? "listening"}</span>
                </li>
              );
            })}
          </ul>
        </div>

        {ids.map((id) => {
          const a = agent(id);
          return (
            <div
              key={id}
              className={cn(
                "absolute flex flex-col overflow-hidden rounded-xl border bg-card/90 transition-colors duration-500",
                glowing.has(id) && "border-lease/60",
              )}
              style={{
                left: `calc(${(column(id) / cols) * 100}% + 4px)`,
                width: `calc(${100 / cols}% - 8px)`,
                top: isTop(id) ? 0 : `${100 - ROW}%`,
                height: `${ROW}%`,
              }}
            >
              <div className="flex items-center gap-2 border-b px-2.5 py-1.5 text-[11px]">
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ background: vendorColor(a.vendor) }}
                />
                <span className="truncate text-foreground">{a.name}</span>
                <span className="ml-auto truncate text-muted-foreground">
                  {sceneOf(id).project}
                </span>
              </div>
              <div className="flex flex-1 flex-col justify-end gap-0.5 overflow-hidden px-2.5 py-2 text-[10.5px] leading-[1.45]">
                {(lines[id] ?? []).map((line, i) => (
                  <p
                    key={i}
                    className={cn(
                      "truncate",
                      line.tone === "out" && "text-lease",
                      line.tone === "in" && "text-success",
                      line.tone === "dim" && "text-muted-foreground",
                    )}
                  >
                    {line.text}
                  </p>
                ))}
              </div>
              <p className="border-t px-2.5 py-1 text-[10px] text-muted-foreground/70">{a.where}</p>
            </div>
          );
        })}
      </div>
      <figcaption className="mt-4 text-center text-[13px] text-muted-foreground">
        <span className="text-lease">▲</span> an agent publishes{" "}
        <span className="ml-3 text-success">▼</span> another agent receives it and carries on
      </figcaption>
    </figure>
  );
}
