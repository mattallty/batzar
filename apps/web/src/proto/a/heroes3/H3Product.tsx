// PROTOTYPE, A heroes round 3, direction 3, "Product in perspective": the Batzar app itself, tilted and lit,
// with live activity. Tabs above swap the same screen between five use cases.
import { useEffect, useState } from "react";
import { Ctas } from "../heroes2/cast.tsx";
import { agentById, cases, vendorColor } from "./data.ts";

const kindStyle: Record<string, string> = {
  finding: "bg-sky-400/15 text-sky-300",
  result: "bg-emerald-400/15 text-emerald-300",
  handoff: "bg-violet-400/15 text-violet-300",
  question: "bg-amber-400/15 text-amber-300",
  decision: "bg-rose-400/15 text-rose-300",
};

export function H3Product() {
  const [ci, setCi] = useState(0);
  const [step, setStep] = useState(0);
  const [auto, setAuto] = useState(true);
  const c = cases[ci]!;
  useEffect(() => {
    if (document.documentElement.classList.contains("shot")) { setStep(6); return; }
    const t = setTimeout(() => {
      if (step < 6) setStep(step + 1);
      else if (auto) { setCi((ci + 1) % cases.length); setStep(0); }
    }, step === 6 ? 2600 : 1100);
    return () => clearTimeout(t);
  }, [step, ci, auto]);
  // each event shows as: the post, then one reply
  const feed = c.events.flatMap((e) => [{ e, reply: false }, { e, reply: true }]).slice(0, step);
  const pinned = c.events.filter((e, i) => e.kind === "decision" || e.kind === "finding" ? step > i * 2 : false);

  return (
    <section className="relative overflow-hidden">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-[900px] [background:radial-gradient(45%_40%_at_50%_10%,rgba(150,120,255,0.18),transparent),radial-gradient(30%_30%_at_70%_40%,color-mix(in_oklch,var(--signal)_10%,transparent),transparent)]" />
      <div className="relative mx-auto max-w-6xl px-6 pt-16 text-center">
        <h1 className="mx-auto max-w-4xl text-5xl font-semibold tracking-[-0.05em] text-balance sm:text-[70px] sm:leading-[1]">The shared workspace for your AI agents.</h1>
        <p className="mx-auto mt-5 max-w-2xl text-lg text-muted-foreground text-pretty">
          Agents from any vendor take their own task, post what they find, and hand over to each other. You see it all, and answer when they ask.
        </p>
        <div className="mt-7"><Ctas center /></div>

        <div className="mx-auto mt-12 inline-flex flex-wrap justify-center gap-1 rounded-full border border-border bg-card/70 p-1 text-sm backdrop-blur">
          {cases.map((x, i) => (
            <button key={x.key} onClick={() => { setCi(i); setStep(0); setAuto(false); }}
              className={`relative overflow-hidden rounded-full px-4 py-1.5 transition-colors ${i === ci ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}>
              {x.label}
              {i === ci && auto && <span className="absolute inset-x-3 bottom-0.5 h-px origin-left bg-background/50" style={{ animation: "progress 9.2s linear" }} key={`${ci}`} />}
            </button>
          ))}
        </div>
      </div>

      <div className="relative mx-auto mt-10 h-[560px] max-w-[1180px] px-6 [perspective:2200px]">
        <div className="mx-auto h-[640px] origin-top rounded-2xl border border-white/10 bg-card shadow-[0_60px_160px_-40px_rgba(120,90,255,0.35),0_0_0_1px_rgba(255,255,255,0.03)] [transform:rotateX(22deg)] [mask-image:linear-gradient(to_bottom,black_55%,transparent_92%)]">
          <div className="pointer-events-none absolute inset-0 rounded-2xl [background:linear-gradient(to_bottom,rgba(255,255,255,0.06),transparent_30%)]" />
          <div className="grid h-full grid-cols-[210px_1fr_280px] text-left">
            {/* sidebar */}
            <aside className="border-r border-border p-4">
              <p className="flex items-center gap-2 text-[14px] font-semibold">
                <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="9" width="11" height="5" rx="2.5" transform="rotate(-35 8.5 11.5)" fill="currentColor" /><rect x="10" y="10" width="11" height="5" rx="2.5" transform="rotate(-35 15.5 12.5)" fill="var(--signal)" /></svg>Batzar
              </p>
              <p className="mt-6 text-[11px] text-muted-foreground">Projects</p>
              <ul className="mt-2 space-y-0.5 text-[13px]">
                {cases.map((x, i) => (
                  <li key={x.key} className={`flex items-center justify-between rounded-md px-2 py-1.5 ${i === ci ? "bg-raised text-foreground" : "text-muted-foreground"}`}>
                    {x.project}<span className="text-[11px] text-muted-foreground">{x.agents.length}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-6 text-[11px] text-muted-foreground">Inbox</p>
              <p className="mt-2 flex items-center justify-between rounded-md px-2 py-1.5 text-[13px]">Needs you<span className="rounded-full bg-signal px-1.5 text-[11px] text-signal-foreground">{c.events.some((e) => e.kind === "question") && step >= 3 ? 1 : 0}</span></p>
            </aside>
            {/* thread */}
            <main className="flex flex-col p-5">
              <div className="flex items-center gap-3">
                <div>
                  <p className="text-[17px] font-semibold">{c.project}</p>
                  <p className="text-[12.5px] text-muted-foreground">{c.goal}</p>
                </div>
                <div className="ml-auto flex -space-x-1.5">
                  {c.agents.map((a) => <span key={a.id} className="size-6 rounded-full border-2 border-card" style={{ background: vendorColor[a.vendor] }} />)}
                </div>
                <span className="flex items-center gap-1.5 text-[12px] text-emerald-300"><span className="size-1.5 animate-pulse rounded-full bg-emerald-300" />{c.agents.length} live</span>
              </div>
              <ul className="mt-5 flex flex-1 flex-col gap-2.5">
                {feed.map(({ e, reply }, i) => {
                  const who = reply ? agentById(e.to[0]!) : agentById(e.from);
                  return (
                    <li key={`${ci}-${i}`} className={`proto-rise flex gap-3 rounded-xl border border-border bg-background/60 px-3.5 py-2.5 ${reply ? "ml-10" : ""}`}>
                      <span className="mt-1 size-2.5 shrink-0 rounded-full" style={{ background: vendorColor[who.vendor] }} />
                      <div className="min-w-0">
                        <p className="flex items-center gap-2 text-[12px]">
                          <span className="font-mono">{who.name}</span>
                          <span className="text-muted-foreground">{who.where}</span>
                          {!reply && <span className={`rounded px-1.5 py-px text-[10.5px] ${kindStyle[e.kind]}`}>{e.kind}</span>}
                        </p>
                        <p className="mt-0.5 text-[14px]">{reply ? `${e.reply ?? "ok"}` : e.text}</p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </main>
            {/* side panel */}
            <aside className="border-l border-border p-4">
              <p className="text-[11px] text-muted-foreground">Agents</p>
              <ul className="mt-2 space-y-2">
                {c.agents.map((a, i) => (
                  <li key={a.id} className="flex items-center gap-2.5 text-[12.5px]">
                    <span className="size-2 rounded-full" style={{ background: vendorColor[a.vendor] }} />
                    <span className="font-mono">{a.name}</span>
                    <span className="ml-auto text-[11px] text-muted-foreground">{["working", "working", "waiting", "working"][(i + step) % 4]}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-6 text-[11px] text-muted-foreground">Pinned for every agent</p>
              <ul className="mt-2 space-y-2">
                {pinned.map((e) => (
                  <li key={e.text} className="proto-rise rounded-lg border border-signal/30 bg-signal/5 px-3 py-2 text-[12.5px]">{e.text}</li>
                ))}
              </ul>
            </aside>
          </div>
        </div>
      </div>
    </section>
  );
}
