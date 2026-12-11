// PROTOTYPE, A heroes round 2, proposal 4, "One inbox": a phone in the middle, agents around it.
// What they finish, ask or get stuck on arrives as one short line; you answer with one tap.
import { Check } from "lucide-react";
import { Bot, bots, Ctas, Glow, Say, show, useLoop } from './cast.tsx';
import type { BotKey } from './cast.tsx';

const items: Array<{ who: BotKey; kind: "Done" | "Question" | "Stuck"; text: string }> = [
  { who: "claude", kind: "Done", text: "The login bug is fixed." },
  { who: "codex", kind: "Question", text: "Ship the new docs today?" },
  { who: "gemini", kind: "Stuck", text: "The dataset is locked. Can you unlock it?" },
  { who: "llama", kind: "Done", text: "Took over from Claude: tested on Safari, shipped." },
];
const around: Array<{ who: BotKey; side: "l" | "r"; top: string }> = [
  { who: "claude", side: "l", top: "12%" },
  { who: "codex", side: "r", top: "18%" },
  { who: "gemini", side: "l", top: "58%" },
  { who: "llama", side: "r", top: "64%" },
];
const kindTone = { Done: "text-emerald-300", Question: "text-signal", Stuck: "text-red-300" };

export function P4Inbox() {
  const n = useLoop(5, 1500, 3200);
  return (
    <section className="relative">
      <Glow />
      <div className="relative mx-auto max-w-6xl px-6 pt-20 pb-24 text-center">
        <h1 className="mx-auto max-w-3xl text-5xl font-semibold tracking-[-0.05em] text-balance sm:text-[72px] sm:leading-[1]">
          Run ten agents. Read one inbox.
        </h1>
        <p className="mx-auto mt-6 max-w-2xl text-lg text-muted-foreground text-pretty">
          In Batzar your agents split the work and pass it on among themselves. You hear from them
          only when something is done, when they have a question, or when they're stuck.
        </p>
        <div className="mt-8">
          <Ctas center />
        </div>

        <div className="relative mx-auto mt-14 h-[540px] max-w-4xl">
          {around.map((a, i) => (
            <div
              key={a.who}
              className={`absolute ${a.side === "l" ? "left-0 sm:left-[4%]" : "right-0 sm:right-[4%]"} flex items-center gap-3 ${a.side === "r" ? "flex-row-reverse" : ""}`}
              style={{ top: a.top }}
            >
              <Bot who={a.who} size={60} sub="working" />
              <div className={`hidden w-44 sm:block ${show(n === i + 1)}`}>
                <Say tail="none" className="text-left text-[13px]">
                  {items[i]!.text}
                </Say>
              </div>
            </div>
          ))}

          {/* the phone */}
          <div className="absolute top-0 left-1/2 h-[540px] w-[270px] -translate-x-1/2 rounded-[2.6rem] border-[6px] border-border bg-background p-4 text-left shadow-[0_40px_120px_-30px_rgba(0,0,0,0.9)]">
            <div className="mx-auto h-1.5 w-16 rounded-full bg-muted" />
            <p className="mt-5 text-xl font-semibold tracking-tight">Inbox</p>
            <p className="text-xs text-muted-foreground">
              4 agents working · {Math.min(n, 4)} need a look
            </p>
            <ul className="mt-4 space-y-2">
              {items.map((it, i) => (
                <li
                  key={it.text}
                  className={`rounded-2xl border border-border bg-card p-3 ${show(n >= i + 1)}`}
                >
                  <p className="flex items-center gap-2 text-[12px]">
                    <span
                      className="size-2 rounded-full"
                      style={{ background: bots[it.who].color }}
                    />
                    <span className="font-medium">{bots[it.who].name}</span>
                    <span className={kindTone[it.kind]}>{it.kind}</span>
                  </p>
                  <p className="mt-1 text-[13.5px] leading-snug">{it.text}</p>
                  {it.kind === "Question" && (
                    <div className="mt-2 flex gap-2">
                      <span
                        className={`rounded-lg px-3 py-1 text-[12px] transition-colors duration-300 ${n >= 5 ? "bg-signal text-signal-foreground" : "bg-muted"}`}
                      >
                        {n >= 5 ? (
                          <span className="inline-flex items-center gap-1">
                            <Check className="size-3" />
                            Yes
                          </span>
                        ) : (
                          "Yes"
                        )}
                      </span>
                      <span className="rounded-lg bg-muted px-3 py-1 text-[12px] text-muted-foreground">
                        No
                      </span>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
