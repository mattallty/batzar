// PROTOTYPE, A heroes round 2, proposal 1, "Chaos, then order": four agents rush the same task,
// then, with Batzar, each takes its own. A switch flips between the two pictures.
import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { BatzarBadge, Bot, bots, Ctas, Glow } from './cast.tsx';
import type { BotKey } from './cast.tsx';

const who: Array<BotKey> = ["claude", "codex", "gemini", "llama"];
const tasks = ["Fix the login bug", "Write the docs", "Speed up search", "Test on Safari"];
const Y = [12.5, 37.5, 62.5, 87.5];

export function P1Chaos() {
  const [ordered, setOrdered] = useState(false);
  const [auto, setAuto] = useState(true);
  useEffect(() => {
    if (document.documentElement.classList.contains("shot")) {
      setOrdered(true);
      return;
    }
    if (!auto || matchMedia("(prefers-reduced-motion: reduce)").matches) {return;}
    const t = setTimeout(() => setOrdered((o) => !o), 3600);
    return () => clearTimeout(t);
  }, [ordered, auto]);

  return (
    <section className="relative">
      <Glow />
      <div className="relative mx-auto max-w-6xl px-6 pt-20 pb-24 text-center">
        <h1 className="mx-auto max-w-4xl text-5xl font-semibold tracking-[-0.05em] text-balance sm:text-[72px] sm:leading-[1]">
          Your AI agents, finally working as a team.
        </h1>
        <p className="mx-auto mt-6 max-w-2xl text-lg text-muted-foreground text-pretty">
          Claude, Codex, Gemini or your own: in Batzar they share one to-do list. Each takes its own
          task, tells the others what it found, and nobody redoes someone else's work.
        </p>
        <div className="mt-8">
          <Ctas center />
        </div>

        <div className="mx-auto mt-14 inline-flex rounded-full border border-border bg-card p-1 text-sm">
          {["Without Batzar", "With Batzar"].map((l, i) => {
            const on = ordered === (i === 1);
            return (
              <button
                key={l}
                onClick={() => {
                  setOrdered(i === 1);
                  setAuto(false);
                }}
                className={`rounded-full px-4 py-1.5 transition-colors ${on ? (i === 1 ? "bg-signal text-signal-foreground" : "bg-destructive/80 text-white") : "text-muted-foreground"}`}
              >
                {l}
              </button>
            );
          })}
        </div>

        <div className="relative mx-auto mt-6 h-[440px] max-w-4xl rounded-3xl border border-border bg-card/60">
          <svg
            className="absolute inset-0 size-full"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {who.map((w, i) => (
              <g key={w}>
                {/* chaos: everyone on the first task */}
                <path
                  d={`M 24 ${Y[i]} C 45 ${Y[i]! + (i % 2 ? 30 : -20)}, 55 ${Y[0]! + 40 - i * 12}, 70 ${Y[0]}`}
                  fill="none"
                  stroke="var(--destructive)"
                  strokeWidth="2"
                  vectorEffect="non-scaling-stroke"
                  strokeDasharray="4 4"
                  className={`transition-opacity duration-700 ${ordered ? "opacity-0" : "opacity-80"}`}
                />
                {/* order: each on its own */}
                <path
                  d={`M 24 ${Y[i]} L 70 ${Y[i]}`}
                  fill="none"
                  stroke={bots[w].color}
                  strokeWidth="2.5"
                  vectorEffect="non-scaling-stroke"
                  className={`transition-opacity duration-700 ${ordered ? "opacity-90" : "opacity-0"}`}
                />
              </g>
            ))}
          </svg>

          <div
            className={`absolute inset-y-3 right-3 left-[67%] rounded-2xl border transition-colors duration-500 ${ordered ? "border-signal/40 bg-signal/5" : "border-dashed border-border"}`}
          />
          <div
            className={`absolute top-[-14px] left-[83%] -translate-x-1/2 transition-opacity duration-500 ${ordered ? "opacity-100" : "opacity-0"}`}
          >
            <BatzarBadge />
          </div>
          <p
            className={`absolute top-[-11px] left-[83%] -translate-x-1/2 text-xs text-muted-foreground transition-opacity duration-500 ${ordered ? "opacity-0" : "opacity-100"}`}
          >
            no shared list
          </p>
          {who.map((w, i) => (
            <div
              key={w}
              className="absolute left-[14%] -translate-x-1/2 -translate-y-1/2"
              style={{ top: `${Y[i]}%` }}
            >
              <Bot who={w} size={56} />
            </div>
          ))}

          {tasks.map((t, i) => {
            const crowded = !ordered && i === 0;
            const idle = !ordered && i > 0;
            return (
              <div
                key={t}
                className="absolute left-[70%] w-[26%] -translate-y-1/2 text-left"
                style={{ top: `${Y[i]}%` }}
              >
                <div
                  className={`rounded-xl border bg-background px-4 py-3 transition-colors duration-500 ${crowded ? "border-destructive/70" : ordered ? "border-signal/40" : "border-border"}`}
                >
                  <p className="text-[15px] font-medium">{t}</p>
                  <p
                    className={`mt-1 text-[13px] ${crowded ? "text-red-300" : ordered ? "text-muted-foreground" : "text-muted-foreground/60"}`}
                  >
                    {crowded ? (
                      "4 agents on it. 3 wasted."
                    ) : idle ? (
                      "Nobody on it"
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        <Check className="size-3.5 text-signal" />
                        {bots[who[i]!].name} is on it
                      </span>
                    )}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
