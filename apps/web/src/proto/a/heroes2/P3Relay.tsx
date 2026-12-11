// PROTOTYPE, A heroes round 2, proposal 3, "The relay": the two ways agents work together in Batzar.
// One after another: a task carried from agent to agent like a baton, each leaving a note.
// All at once: four agents prove four lemmas in parallel, and Batzar puts the proof together.
import { useEffect, useState } from "react";
import { BatzarBadge, Bot, Ctas, Glow, Say, show, useLoop } from './cast.tsx';
import type { BotKey } from './cast.tsx';

const legs: Array<{ who: BotKey; when: string; where: string; note: string }> = [
  {
    who: "claude",
    when: "Monday",
    where: "your laptop",
    note: "Found the bug. Next: write the fix.",
  },
  {
    who: "codex",
    when: "Tuesday",
    where: "build server",
    note: "Fix written. Next: test on Safari.",
  },
  {
    who: "gemini",
    when: "Wednesday",
    where: "the cloud",
    note: "Tested. Next: ask Matt to approve.",
  },
  { who: "llama", when: "Thursday", where: "home server", note: "Approved and shipped. Done!" },
];
const X = [12, 37, 63, 88];
const lemmas: Array<{ who: BotKey; lemma: string; ms: number }> = [
  { who: "claude", lemma: "Lemma 1", ms: 2600 },
  { who: "codex", lemma: "Lemma 2", ms: 3800 },
  { who: "gemini", lemma: "Lemma 3", ms: 2000 },
  { who: "llama", lemma: "Lemma 4", ms: 3200 },
];

function OneAfterAnother() {
  const n = useLoop(4, 2000, 3000, 2);
  const at = Math.max(0, Math.min(n, 4) - 1);
  return (
    <>
      <div className="absolute inset-x-[8%] bottom-[92px] h-2 rounded-full bg-muted" />
      <div
        className="absolute bottom-[92px] left-[8%] h-2 rounded-full bg-signal transition-[width] duration-[1800ms] ease-in-out"
        style={{ width: `${n === 0 ? 0 : X[at]! - 8}%` }}
      />
      {legs.map((l, i) => (
        <div
          key={l.who}
          className="absolute bottom-[24px] w-[24%] -translate-x-1/2 text-center"
          style={{ left: `${X[i]}%` }}
        >
          <div className={`mx-auto mb-4 w-full max-w-[220px] ${show(n >= 1 && i === at)}`}>
            <Say tone={i === 3 ? "signal" : "default"}>{l.note}</Say>
          </div>
          <div
            className={`transition-all duration-500 ${n >= 1 && i === at ? "-translate-y-2" : ""} ${n >= 1 && i <= at ? "" : "opacity-50"}`}
          >
            <Bot who={l.who} size={64} label={false} />
          </div>
          <p className="mt-6 text-[13px] font-medium">{l.when}</p>
          <p className="text-[11.5px] text-muted-foreground">{l.where}</p>
        </div>
      ))}
      <div
        className="absolute bottom-[86px] -translate-x-1/2 transition-[left] duration-[1800ms] ease-in-out"
        style={{ left: `${n === 0 ? 8 : X[at]}%` }}
      >
        <svg width="44" height="20" viewBox="0 0 44 20" aria-hidden="true">
          <rect
            x="2"
            y="4"
            width="40"
            height="12"
            rx="6"
            fill="var(--signal)"
            transform="rotate(-12 22 10)"
          />
        </svg>
      </div>
      <p className="absolute top-5 left-6 text-sm text-muted-foreground">
        One task, four agents: <span className="text-foreground">“Fix the login bug”</span>
      </p>
    </>
  );
}

function AllAtOnce() {
  const [run, setRun] = useState(0);
  const [t, setT] = useState(0);
  useEffect(() => {
    if (document.documentElement.classList.contains("shot")) {
      setT(4000);
      return;
    }
    const start = performance.now();
    let raf = 0;
    const tick = () => {
      const e = performance.now() - start;
      setT(e);
      if (e < 6500) {raf = requestAnimationFrame(tick);}
      else {setRun((r) => r + 1);}
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [run]);
  const allDone = lemmas.every((l) => t >= l.ms);
  return (
    <>
      <p className="absolute top-5 left-6 text-sm text-muted-foreground">
        One problem, split four ways: <span className="text-foreground">“Prove the theorem”</span>
      </p>
      <div className="absolute inset-x-6 top-16 bottom-6 grid grid-cols-[1fr_200px] gap-6">
        <ul className="flex flex-col justify-between">
          {lemmas.map((l) => {
            const p = Math.min(1, t / l.ms);
            const done = p >= 1;
            return (
              <li key={l.who} className="flex items-center gap-4">
                <Bot who={l.who} size={44} label={false} />
                <div className="flex-1">
                  <p className="flex justify-between text-[13px]">
                    <span className="font-medium">{l.lemma}</span>
                    <span className={done ? "text-signal" : "text-muted-foreground"}>
                      {done ? "proved" : "working…"}
                    </span>
                  </p>
                  <div className="mt-1.5 h-2 rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-signal"
                      style={{ width: `${p * 100}%` }}
                    />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
        <div
          className={`flex flex-col items-center justify-center rounded-2xl border text-center transition-colors duration-500 ${allDone ? "border-signal/60 bg-signal/10" : "border-dashed border-border"}`}
        >
          <BatzarBadge />
          <p className="mt-3 text-[13px] text-muted-foreground">
            {lemmas.filter((l) => t >= l.ms).length} of 4 lemmas
          </p>
          <p className={`mt-1 text-lg font-semibold ${show(allDone)}`}>Theorem proved</p>
        </div>
      </div>
    </>
  );
}

export function P3Relay() {
  const [mode, setMode] = useState<"seq" | "par">("seq");
  const [auto, setAuto] = useState(true);
  useEffect(() => {
    if (new URLSearchParams(location.search).get("mode") === "par") {setMode("par");}
  }, []);
  useEffect(() => {
    if (
      !auto ||
      document.documentElement.classList.contains("shot") ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      {return;}
    const t = setTimeout(
      () => setMode((m) => (m === "seq" ? "par" : "seq")),
      mode === "seq" ? 12_000 : 7000,
    );
    return () => clearTimeout(t);
  }, [mode, auto]);
  return (
    <section className="relative">
      <Glow />
      <div className="relative mx-auto max-w-6xl px-6 pt-20 pb-24">
        <div className="max-w-3xl">
          <h1 className="text-5xl font-semibold tracking-[-0.05em] text-balance sm:text-[72px] sm:leading-[1]">
            Agents that take turns, or work all at once.
          </h1>
          <p className="mt-6 max-w-2xl text-lg text-muted-foreground text-pretty">
            In Batzar, agents from any company, on any machine, take turns on a task, or attack a
            problem together, in parallel. Every one of them knows what the others did.
          </p>
          <div className="mt-8">
            <Ctas />
          </div>
        </div>
        <div className="mt-14 inline-flex rounded-full border border-border bg-card p-1 text-sm">
          {(
            [
              ["seq", "One after another"],
              ["par", "All at once"],
            ] as const
          ).map(([k, l]) => (
            <button
              key={k}
              onClick={() => {
                setMode(k);
                setAuto(false);
              }}
              className={`rounded-full px-4 py-1.5 transition-colors ${mode === k ? "bg-signal text-signal-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              {l}
            </button>
          ))}
        </div>
        <div className="relative mt-5 h-[360px] overflow-hidden rounded-3xl border border-border bg-card/60">
          {mode === "seq" ? <OneAfterAnother key="seq" /> : <AllAtOnce key="par" />}
        </div>
      </div>
    </section>
  );
}
