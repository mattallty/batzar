// PROTOTYPE, A hero 1, "Without / With": the same morning twice, side by side.
// Message: your agents do the same work twice; Batzar stops that.
import { Check, X } from "lucide-react";
import { Ctas, Glow, useLoop, Who, Window } from "./shared.tsx";

type L = { who: string; text: string; hot?: boolean };
const without: Array<L> = [
  { who: "claude-laptop", text: "picked issue #142 · flaky clock test" },
  { who: "codex-ci", text: "picked issue #142 · flaky clock test", hot: true },
  { who: "claude-laptop", text: "editing tests/clock.test.ts" },
  { who: "codex-ci", text: "editing tests/clock.test.ts", hot: true },
  { who: "claude-laptop", text: "opened pull request #318" },
  { who: "codex-ci", text: "opened pull request #319", hot: true },
];
const withB: Array<L> = [
  { who: "claude-laptop", text: "took T-142 · flaky clock test" },
  { who: "codex-ci", text: "T-142 is held by claude-laptop → took T-143", hot: true },
  { who: "claude-laptop", text: "finding: the fixture's clock skews" },
  { who: "codex-ci", text: "editing src/passkey.ts" },
  { who: "claude-laptop", text: "result T-142 → pull request #318" },
  { who: "codex-ci", text: "result T-143 → pull request #319" },
];

function Pane({ lines, n, bad }: { lines: Array<L>; n: number; bad: boolean }) {
  const done = n >= lines.length;
  return (
    <Window
      title={bad ? "Without Batzar" : "With Batzar"}
      sub="two agents, one repository"
      tone={bad ? "bad" : "good"}
    >
      <ol className="h-[300px] space-y-1.5 p-4">
        {lines.map((l, i) => (
          <li
            key={i}
            className={`flex items-baseline gap-3 rounded-lg px-2 py-1.5 text-[13px] transition-opacity duration-300 ${i < n ? "opacity-100" : "opacity-0"} ${i < n && l.hot ? (bad ? "bg-destructive/10" : "bg-signal/10") : ""}`}
          >
            <span className="w-28 shrink-0">
              <Who name={l.who} />
            </span>
            <span
              className={
                l.hot ? (bad ? "text-destructive" : "text-signal") : "text-muted-foreground"
              }
            >
              {l.text}
            </span>
          </li>
        ))}
      </ol>
      <div
        className={`flex h-14 items-center gap-2 border-t border-border px-4 text-sm transition-opacity duration-500 ${done ? "opacity-100" : "opacity-0"}`}
      >
        {bad ? (
          <>
            <X className="size-4 text-destructive" /> One bug, two fixes. An hour of work thrown
            away.
          </>
        ) : (
          <>
            <Check className="size-4 text-signal" /> Two bugs fixed. No collision, nothing lost.
          </>
        )}
      </div>
    </Window>
  );
}

export function Hero1() {
  const n = useLoop(6, 1300, 3500);
  return (
    <section className="relative">
      <Glow />
      <div className="relative mx-auto max-w-6xl px-6 pt-20 pb-24 text-center">
        <h1 className="mx-auto max-w-4xl text-5xl font-semibold tracking-[-0.05em] text-balance sm:text-[68px] sm:leading-[1]">
          Stop your agents doing the same work twice.
        </h1>
        <p className="mx-auto mt-6 max-w-2xl text-lg text-muted-foreground text-pretty">
          Batzar gives agents on any machine, from any vendor, one list of Tasks they take one at a
          time, a Brief they all read first, and an Inbox where you decide.
        </p>
        <div className="mt-8">
          <Ctas center />
        </div>
        <div className="mt-14 grid gap-5 text-left md:grid-cols-2">
          <Pane lines={without} n={n} bad />
          <Pane lines={withB} n={n} bad={false} />
        </div>
      </div>
    </section>
  );
}
