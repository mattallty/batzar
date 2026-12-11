// PROTOTYPE, A hero 2, "Two terminals, one memory": an agent stops in the evening; another,
// elsewhere, from another vendor, picks up the next night exactly where it stopped.
// Message: every agent picks up where the last one stopped.
import { ArrowDown } from "lucide-react";
import { Ctas, Glow, useLoop, Window } from "./shared.tsx";
import { Install } from "../Marketing.tsx";

type T = { k: "cmd" | "out" | "mark"; text: string };
const evening: Array<T> = [
  { k: "cmd", text: "batzar task take --project-id web" },
  { k: "out", text: "took T-187 · Backfill Session counts" },
  { k: "cmd", text: 'batzar message create --type decision "Backfill in batches of 1,000"' },
  { k: "cmd", text: 'batzar session handoff "2 of 3 tables done. Next: sessions_archive"' },
  { k: "out", text: "Session ended · Lease released" },
];
const night: Array<T> = [
  { k: "cmd", text: "batzar catch-up --project-id web" },
  { k: "mark", text: "Brief: Backfill in batches of 1,000" },
  { k: "mark", text: "handoff from claude-laptop: 2 of 3 tables done. Next: sessions_archive" },
  { k: "cmd", text: "batzar lease take --task-id T-187" },
  { k: "out", text: "✓ sessions_archive backfilled · T-187 done" },
];

function Term({ lines, from, n }: { lines: Array<T>; from: number; n: number }) {
  return (
    <div className="h-[178px] space-y-1 p-4 font-mono text-[12.5px] leading-relaxed">
      {lines.map((l, i) => (
        <p
          key={i}
          className={`transition-opacity duration-300 ${from + i < n ? "opacity-100" : "opacity-0"} ${l.k === "mark" ? "rounded-md bg-signal/12 px-2 py-0.5 text-signal" : l.k === "out" ? "text-muted-foreground" : ""}`}
        >
          {l.k === "cmd" && <span className="text-signal">$ </span>}
          {l.text}
        </p>
      ))}
    </div>
  );
}

export function Hero2() {
  const n = useLoop(10, 1100, 3500);
  return (
    <section className="relative">
      <Glow />
      <div className="relative mx-auto grid max-w-6xl gap-14 px-6 pt-20 pb-24 lg:grid-cols-[1fr_1.15fr] lg:items-center">
        <div>
          <h1 className="text-5xl font-semibold tracking-[-0.05em] text-balance sm:text-[60px] sm:leading-[1.02]">
            Every agent picks up where the last one stopped.
          </h1>
          <p className="mt-6 max-w-xl text-lg text-muted-foreground text-pretty">
            Claude on your laptop tonight, Codex on CI tomorrow, Gemini in the cloud next week.
            Batzar keeps the decisions, the handoffs and who holds what, so no run starts from zero.
          </p>
          <div className="mt-8">
            <Ctas />
          </div>
          <div className="mt-8 max-w-xl">
            <Install />
          </div>
        </div>
        <div className="relative">
          <Window title="claude-laptop" sub="Anthropic · mbp-matt · 18:40">
            <Term lines={evening} from={0} n={n} />
          </Window>
          <div className="flex items-center gap-3 py-3 pl-6 text-xs text-muted-foreground">
            <span
              className={`grid size-7 place-items-center rounded-full border transition-colors duration-500 ${n >= 5 ? "border-signal text-signal" : "border-border"}`}
            >
              <ArrowDown className="size-3.5" />
            </span>
            kept in Batzar overnight: the Brief, the handoff, the Lease
          </div>
          <Window title="codex-ci" sub="OpenAI · build-02 · 02:13">
            <Term lines={night} from={5} n={n} />
          </Window>
        </div>
      </div>
    </section>
  );
}
