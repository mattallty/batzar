// PROTOTYPE (website directions), B "Console": the use-case template, laid out like a manual page.
import { agents, fleet, install, useCases } from "../content.ts";
import { Command, Copyable, Footer, Nav } from "./parts.tsx";

const sections = [
  { id: "synopsis", label: "synopsis" },
  { id: "problem", label: "without batzar" },
  { id: "how", label: "with batzar" },
  { id: "start", label: "start" },
  { id: "see-also", label: "see also" },
];

export function UseCase() {
  return (
    <div>
      <Nav />
      <main className="mx-auto grid max-w-[1200px] gap-12 px-6 pt-14 md:grid-cols-[200px_1fr]">
        <aside className="hidden md:block">
          <nav className="sticky top-8 space-y-2 font-mono text-[13px] text-muted-foreground">
            <a href="/proto/b#use-cases" className="block hover:text-foreground">← use-cases/</a>
            <p className="pt-3 text-foreground">fleet/</p>
            {sections.map((s) => (
              <a key={s.id} href={`#${s.id}`} className="block pl-3 hover:text-primary">{s.label}</a>
            ))}
          </nav>
        </aside>
        <div className="min-w-0">
          <section id="synopsis">
            <h1 className="font-display text-[40px] leading-tight font-semibold tracking-[-0.03em] text-balance">{fleet.title}</h1>
            <p className="mt-4 max-w-2xl text-[17px] text-muted-foreground">{fleet.short}</p>
            <div className="mt-10 overflow-x-auto rounded-sm border border-border bg-card p-4 font-mono text-[12.5px]">
              <p><span className="text-primary">$</span> batzar agent list --owner me</p>
              <table className="mt-3 w-full min-w-[560px] text-left">
                <thead className="text-muted-foreground">
                  <tr><th className="pr-6 font-normal">handle</th><th className="pr-6 font-normal">vendor</th><th className="pr-6 font-normal">machine</th><th className="pr-6 font-normal">state</th><th className="font-normal">lease</th></tr>
                </thead>
                <tbody>
                  {agents.map((a) => (
                    <tr key={a.handle}>
                      <td className="pr-6 pt-1">{a.handle}</td>
                      <td className="pr-6 pt-1 text-muted-foreground">{a.vendor.toLowerCase()}</td>
                      <td className="pr-6 pt-1 text-muted-foreground">{a.machine}</td>
                      <td className={`pr-6 pt-1 ${a.state === "working" ? "text-primary" : a.state === "waiting" ? "text-signal" : "text-muted-foreground"}`}>{a.state}</td>
                      <td className="pt-1 text-muted-foreground">{a.task ? `${a.task} ${a.lease}` : "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section id="problem" className="mt-16 space-y-4">
            <Command>without batzar</Command>
            <ul className="space-y-2 text-lg">
              {fleet.pains.map((p) => (
                <li key={p} className="flex gap-3"><span className="font-mono text-signal">✕</span>{p}</li>
              ))}
            </ul>
          </section>

          <section id="how" className="mt-16 space-y-6">
            <Command>with batzar</Command>
            <dl className="space-y-6">
              {fleet.answers.map((a) => (
                <div key={a.term} className="grid gap-2 sm:grid-cols-[140px_1fr]">
                  <dt className="font-mono text-sm text-primary">{a.term.toLowerCase()}</dt>
                  <dd className="max-w-2xl text-muted-foreground">{a.text}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section id="start" className="mt-16 space-y-4">
            <Command>start on each machine</Command>
            <div className="grid max-w-3xl gap-2">
              <Copyable text={install.curl} />
              <Copyable text="batzar auth register && batzar auth claim" />
              <Copyable text={install.mcp} prompt="mcp" />
            </div>
            <a href="/proto/b#waitlist" className="inline-block rounded-sm bg-primary px-3 py-2 font-mono text-[13px] text-primary-foreground">join the waitlist</a>
          </section>

          <section id="see-also" className="mt-16 space-y-3">
            <Command>see also</Command>
            <p className="font-mono text-sm text-muted-foreground">
              {useCases.filter((u) => u.slug !== "fleet").map((u, i) => (
                <span key={u.slug}>{i > 0 && ", "}<span className="text-foreground">{u.slug}</span>(7)</span>
              ))}
            </p>
          </section>
        </div>
      </main>
      <Footer />
    </div>
  );
}
