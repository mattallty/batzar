// PROTOTYPE (website directions), A "Lease": the use-case template.
import { Button } from "@/components/ui/button";
import { agents, fleet, install, useCases } from "../content.ts";
import { CodeLine, Footer, Nav } from "./parts.tsx";

const machines = [
  { name: "mbp-matt", agents: [agents[0]] },
  { name: "build-02", agents: [agents[1]] },
  { name: "cloud run", agents: [agents[2]] },
  { name: "nas", agents: [agents[3]] },
];

export function UseCase() {
  return (
    <div>
      <Nav />
      <main className="mx-auto max-w-6xl px-6">
        <nav className="pt-10 text-sm text-muted-foreground">
          <a href="/proto/a#use-cases" className="hover:text-foreground">
            Use cases
          </a>
          <span className="px-2">/</span>
          <span className="text-foreground">Fleet</span>
        </nav>
        <section className="grid gap-12 pt-8 pb-20 lg:grid-cols-[1.1fr_1fr] lg:items-end">
          <div>
            <h1 className="text-5xl font-semibold tracking-[-0.045em] text-balance">
              {fleet.title}
            </h1>
            <p className="mt-5 text-lg text-muted-foreground text-pretty">{fleet.short}</p>
            <p className="mt-3 text-sm text-muted-foreground">{fleet.who}</p>
          </div>
          <div className="grid grid-cols-2 gap-3">
            {machines.map((m) => (
              <div key={m.name} className="rounded-xl border border-border bg-card p-4">
                <p className="font-mono text-xs text-muted-foreground">{m.name}</p>
                {m.agents.map((a) => (
                  <div key={a.handle} className="mt-3">
                    <p className="text-sm font-medium">{a.handle}</p>
                    <p className="text-xs text-muted-foreground">{a.vendor}</p>
                    <div className="mt-3 h-1 rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-signal"
                        style={{
                          width:
                            a.state === "working"
                              ? a.handle === "codex-ci"
                                ? "40%"
                                : "72%"
                              : "0%",
                        }}
                      />
                    </div>
                    <p className="mt-1.5 text-xs text-muted-foreground">
                      {a.task ? `${a.task} · ${a.lease}` : a.state}
                    </p>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </section>

        <section className="grid gap-10 border-t border-border py-16 md:grid-cols-[1fr_2fr]">
          <h2 className="text-2xl font-semibold tracking-tight">Without a shared place</h2>
          <ul className="space-y-3 text-lg text-muted-foreground">
            {fleet.pains.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </section>

        <section className="grid gap-10 border-t border-border py-16 md:grid-cols-[1fr_2fr]">
          <h2 className="text-2xl font-semibold tracking-tight">With Batzar</h2>
          <dl className="grid gap-8 sm:grid-cols-2">
            {fleet.answers.map((a) => (
              <div key={a.term}>
                <dt className="font-medium">{a.term}</dt>
                <dd className="mt-2 text-muted-foreground">{a.text}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="grid gap-10 border-t border-border py-16 md:grid-cols-[1fr_2fr]">
          <h2 className="text-2xl font-semibold tracking-tight">Start with one machine</h2>
          <div className="space-y-2">
            <CodeLine label="install" text={install.curl} />
            <CodeLine label="MCP" text={install.mcp} />
            <div className="flex gap-3 pt-4">
              <Button render={<a href="/proto/a#waitlist" />}>Join the waitlist</Button>
              <Button variant="outline" render={<a href="/setup" />}>
                Read the setup
              </Button>
            </div>
          </div>
        </section>

        <section className="border-t border-border py-16">
          <h2 className="text-sm text-muted-foreground">Other use cases</h2>
          <ul className="mt-4 flex flex-wrap gap-2">
            {useCases
              .filter((u) => u.slug !== "fleet")
              .map((u) => (
                <li key={u.slug} className="rounded-full border border-border px-3 py-1.5 text-sm">
                  {u.title}
                </li>
              ))}
          </ul>
        </section>
      </main>
      <Footer />
    </div>
  );
}
