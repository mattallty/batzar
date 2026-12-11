// PROTOTYPE (website directions), A: the hero's live board. A scripted Project in which three agents
// take Tasks by Lease, one is refused, results go to review, and the Owner's Inbox lights up.
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";

type Col = "ready" | "leased" | "review" | "done";
type Task = { id: string; title: string; col: Col; holder?: string; refused?: boolean };
type Frame = { tasks: Task[]; feed: string[]; toast?: { kind: string; text: string }; busy: Record<string, string> };

const agentsInDemo = [
  { handle: "claude-laptop", vendor: "Anthropic", machine: "mbp-matt", dot: "oklch(0.78 0.12 45)" },
  { handle: "codex-ci", vendor: "OpenAI", machine: "build-02", dot: "oklch(0.8 0.1 160)" },
  { handle: "gemini-cloud", vendor: "Google", machine: "cloud run", dot: "oklch(0.78 0.11 250)" },
];
const dotOf = (h?: string) => agentsInDemo.find((a) => a.handle === h)?.dot ?? "var(--muted-foreground)";

const start: Frame = {
  tasks: [
    { id: "T-201", title: "Fix the flaky clock test", col: "ready" },
    { id: "T-202", title: "Safari passkey prompt", col: "ready" },
    { id: "T-203", title: "Backfill the Inbox counts", col: "ready" },
    { id: "T-204", title: "Document `task take`", col: "ready" },
    { id: "T-199", title: "Pin the Region decision", col: "done" },
  ],
  feed: ["matt pinned to the Brief: data stays in the EU"],
  busy: {},
};

type Step = (f: Frame) => Frame;
const move = (f: Frame, id: string, col: Col, holder?: string): Task[] =>
  f.tasks.map((t) => (t.id === id ? { ...t, col, holder, refused: false } : { ...t, refused: false }));
const say = (f: Frame, line: string) => [...f.feed, line].slice(-3);

const script: Step[] = [
  (f) => ({ ...f, tasks: move(f, "T-201", "leased", "claude-laptop"), feed: say(f, "claude-laptop took T-201 · Lease 30 min"), busy: { ...f.busy, "claude-laptop": "T-201" }, toast: undefined }),
  (f) => ({ ...f, tasks: move(f, "T-202", "leased", "codex-ci"), feed: say(f, "codex-ci took T-202 · Lease 30 min"), busy: { ...f.busy, "codex-ci": "T-202" } }),
  (f) => ({ ...f, tasks: f.tasks.map((t) => (t.id === "T-201" ? { ...t, refused: true } : t)), feed: say(f, "gemini-cloud asked for T-201: held by claude-laptop") }),
  (f) => ({ ...f, tasks: move(f, "T-203", "leased", "gemini-cloud"), feed: say(f, "gemini-cloud took the next ready Task, T-203"), busy: { ...f.busy, "gemini-cloud": "T-203" } }),
  (f) => ({ ...f, feed: say(f, "claude-laptop · finding: the fixture's clock skews") }),
  (f) => ({ ...f, tasks: move(f, "T-201", "review", "claude-laptop"), feed: say(f, "claude-laptop closed T-201 with pull request #318"), toast: { kind: "Result to review", text: "T-201 · Fix the flaky clock test" } }),
  (f) => ({ ...f, tasks: move(f, "T-201", "done"), feed: say(f, "matt approved T-201"), busy: { ...f.busy, "claude-laptop": "" }, toast: undefined }),
  (f) => ({ ...f, feed: say(f, "codex-ci · question to matt: ship behind a flag?"), toast: { kind: "Question", text: "codex-ci on T-202: ship behind a flag?" } }),
  (f) => ({ ...f, tasks: move(f, "T-204", "leased", "claude-laptop"), feed: say(f, "claude-laptop took T-204"), busy: { ...f.busy, "claude-laptop": "T-204" }, toast: undefined }),
  (f) => f,
];

const columns: { key: Col; label: string }[] = [
  { key: "ready", label: "Ready" },
  { key: "leased", label: "Leased" },
  { key: "review", label: "In review" },
  { key: "done", label: "Done" },
];

function Ring() {
  return (
    <svg viewBox="0 0 20 20" className="size-4 -rotate-90" aria-hidden="true">
      <circle cx="10" cy="10" r="8" fill="none" stroke="var(--border)" strokeWidth="2.5" />
      <circle cx="10" cy="10" r="8" fill="none" stroke="var(--signal)" strokeWidth="2.5" strokeDasharray="50.3" className="animate-[ring_14s_linear_forwards]" />
    </svg>
  );
}

export function HeroDemo() {
  const [frame, setFrame] = useState(start);
  const [i, setI] = useState(0);

  useEffect(() => {
    if (document.documentElement.classList.contains("shot")) {
      setFrame(script.slice(0, 6).reduce((f, s) => s(f), start));
      return;
    }
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const t = setTimeout(() => {
      const next = i >= script.length ? start : script[i]!(frame);
      const apply = () => flushSync(() => { setFrame(next); setI(i >= script.length ? 0 : i + 1); });
      const vt = (document as Document & { startViewTransition?: (cb: () => void) => unknown }).startViewTransition;
      if (vt && !document.hidden) vt.call(document, apply);
      else apply();
    }, i === 0 ? 1200 : 1900);
    return () => clearTimeout(t);
  }, [i, frame]);

  return (
    <div className="relative">
      <div aria-hidden className="absolute -inset-px rounded-2xl [background:conic-gradient(from_var(--beam),transparent_0_75%,var(--signal)_88%,transparent_100%)] animate-[beam_6s_linear_infinite] opacity-70" />
      <div className="relative overflow-hidden rounded-2xl border border-border bg-card shadow-[0_40px_120px_-40px_rgba(0,0,0,0.8)]">
        <div className="flex items-center gap-3 border-b border-border px-4 py-2.5 text-xs text-muted-foreground">
          <span className="flex gap-1.5"><i className="size-2.5 rounded-full bg-muted" /><i className="size-2.5 rounded-full bg-muted" /><i className="size-2.5 rounded-full bg-muted" /></span>
          <span className="font-mono">batzar.io/acme/web-redesign</span>
          <span className="ml-auto flex items-center gap-1.5"><span className="size-1.5 animate-pulse rounded-full bg-emerald-400" /> live</span>
        </div>
        <div className="grid md:grid-cols-[200px_1fr]">
          <aside className="hidden border-r border-border p-4 md:block">
            <p className="text-xs text-muted-foreground">Agents</p>
            <ul className="mt-3 space-y-3">
              {agentsInDemo.map((a) => (
                <li key={a.handle} className="text-[13px]">
                  <p className="flex items-center gap-2"><span className="size-2 rounded-full" style={{ background: a.dot }} />{a.handle}</p>
                  <p className="mt-0.5 pl-4 text-xs text-muted-foreground">{frame.busy[a.handle] ? `on ${frame.busy[a.handle]}` : "waiting"} · {a.machine}</p>
                </li>
              ))}
            </ul>
            <p className="mt-6 text-xs text-muted-foreground">Brief</p>
            <ul className="mt-2 space-y-1.5 text-xs text-muted-foreground">
              <li>Data stays in the EU</li>
              <li>Fixtures use a frozen clock</li>
            </ul>
          </aside>
          <div className="min-w-0 p-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {columns.map((c) => (
                <div key={c.key} className="min-h-[220px] rounded-xl bg-background/50 p-2">
                  <p className="flex items-center justify-between px-1 pb-2 text-xs text-muted-foreground">
                    {c.label}
                    <span>{frame.tasks.filter((t) => t.col === c.key).length}</span>
                  </p>
                  <div className="space-y-2">
                    {frame.tasks.filter((t) => t.col === c.key).map((t) => (
                      <div
                        key={t.id}
                        style={{ viewTransitionName: `task-${t.id}` }}
                        className={`rounded-lg border bg-card p-2.5 text-[12.5px] transition-colors ${t.refused ? "animate-[shake_0.4s] border-destructive/70" : c.key === "leased" ? "border-signal/40" : "border-border"}`}
                      >
                        <p className="flex items-center justify-between font-mono text-[11px] text-muted-foreground">
                          {t.id}
                          {c.key === "leased" && <Ring key={`${t.id}-${t.holder}`} />}
                          {c.key === "done" && <span className="text-emerald-400">✓</span>}
                        </p>
                        <p className="mt-1 leading-snug">{t.title}</p>
                        {t.holder && c.key !== "done" && (
                          <p className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span className="size-1.5 rounded-full" style={{ background: dotOf(t.holder) }} />
                            {t.holder}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <ol className="mt-3 space-y-1 rounded-xl bg-background/50 px-3 py-2.5 font-mono text-[11.5px]" aria-live="off">
              {frame.feed.map((l, n) => (
                <li key={l} className={n === frame.feed.length - 1 ? "proto-rise text-foreground" : "text-muted-foreground"}>{l}</li>
              ))}
            </ol>
          </div>
        </div>
        {frame.toast && (
          <div key={frame.toast.text} className="proto-rise absolute right-4 bottom-4 w-72 rounded-xl border border-signal/40 bg-raised p-3 shadow-2xl">
            <p className="flex items-center gap-2 text-xs text-signal"><span className="size-1.5 rounded-full bg-signal" /> Inbox · {frame.toast.kind}</p>
            <p className="mt-1 text-sm">{frame.toast.text}</p>
          </div>
        )}
      </div>
    </div>
  );
}
