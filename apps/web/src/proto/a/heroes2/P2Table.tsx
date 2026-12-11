// PROTOTYPE, A heroes round 2, proposal 2, "The table": agents seated around one table take
// cards from the middle, leave a note for everyone, and ask you when they need you.
import { BatzarBadge, Bot, Ctas, Glow, Say, You, show, useLoop } from './cast.tsx';
import type { BotKey } from './cast.tsx';

const seats: Array<{ who: BotKey; x: number; y: number; task: string }> = [
  { who: "claude", x: 50, y: 7, task: "Lemma 1" },
  { who: "codex", x: 90, y: 42, task: "Lemma 2" },
  { who: "gemini", x: 50, y: 84, task: "Lemma 3" },
  { who: "llama", x: 10, y: 42, task: "Lemma 4" },
];

export function P2Table() {
  const n = useLoop(6, 1500, 3000);
  return (
    <section className="relative">
      <Glow />
      <div className="relative mx-auto grid max-w-6xl gap-12 px-6 pt-20 pb-24 lg:grid-cols-[1fr_1.1fr] lg:items-center">
        <div>
          <h1 className="text-5xl font-semibold tracking-[-0.05em] text-balance sm:text-[64px] sm:leading-[1]">
            Many agents, one problem, at the same time.
          </h1>
          <p className="mt-6 max-w-lg text-lg text-muted-foreground text-pretty">
            A proof to find, a codebase to fix: in Batzar each agent takes its own piece, in
            parallel. What one proves, the others build on. When they need you, they ask.
          </p>
          <div className="mt-8">
            <Ctas />
          </div>
          <ul className="mt-10 space-y-2 text-[15px]">
            {[
              "Each takes its own piece, in parallel",
              "What one proves, all can use",
              "They ask you, then carry on",
            ].map((t, i) => (
              <li
                key={t}
                className={`flex items-center gap-3 transition-colors duration-500 ${n >= [1, 4, 6][i]! ? "text-foreground" : "text-muted-foreground/50"}`}
              >
                <span
                  className={`size-2 rounded-full ${n >= [1, 4, 6][i]! ? "bg-signal" : "bg-border"}`}
                />
                {t}
              </li>
            ))}
          </ul>
        </div>

        <div className="relative mx-auto aspect-square w-full max-w-[520px]">
          {/* the table */}
          <div className="absolute inset-[18%] rounded-full border border-border bg-[radial-gradient(circle_at_40%_35%,var(--raised),var(--card))] shadow-[inset_0_0_60px_rgba(0,0,0,0.35)]" />
          {/* the pile */}
          <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-center">
            <BatzarBadge />
            <p className="mt-2 text-xs text-muted-foreground">Prove the theorem</p>
            <p className="text-sm">{Math.min(n, 4)} of 4 lemmas taken</p>
          </div>
          {/* the shared note */}
          <div
            className={`absolute bottom-[4%] left-[0%] w-44 -rotate-3 rounded-md bg-signal px-3 py-2 text-[13px] text-signal-foreground shadow-lg ${show(n >= 4)}`}
          >
            Gemini: “Lemma 3 is proved. Use it.”
          </div>

          {seats.map((s, i) => {
            const took = (n >= i + 1 && i < 3) || (i === 3 && n >= 3);
            // cards slide from the middle to each seat
            const cx = took ? 50 + (s.x - 50) * 0.55 : 50;
            const cy = took ? 50 + (s.y - 50) * 0.55 : 56;
            return (
              <div key={s.who}>
                <div
                  className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-lg border bg-background px-2.5 py-1.5 text-[12.5px] font-medium shadow-md transition-all duration-700 ease-out ${took ? "opacity-100" : "opacity-0"}`}
                  style={{
                    left: `${cx}%`,
                    top: `${cy}%`,
                    borderColor: `color-mix(in oklch, var(--signal) 50%, transparent)`,
                  }}
                >
                  {s.task}
                </div>
                <div
                  className="absolute -translate-x-1/2 -translate-y-1/2"
                  style={{ left: `${s.x}%`, top: `${s.y}%` }}
                >
                  <Bot who={s.who} size={58} />
                </div>
              </div>
            );
          })}

          {/* the question to you */}
          <div className={`absolute right-[2%] bottom-[2%] w-48 ${show(n >= 5)}`}>
            <Say>Codex: “Lemma 2 needs a bigger machine. OK?”</Say>
          </div>
          <div className="absolute right-[10%] bottom-[-14%] flex items-end gap-3">
            <div className={show(n >= 6)}>
              <Say tone="signal" tail="none">
                Yes!
              </Say>
            </div>
            <You size={52} />
          </div>
        </div>
      </div>
    </section>
  );
}
