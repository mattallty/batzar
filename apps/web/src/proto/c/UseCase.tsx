// PROTOTYPE (website directions), C "Bazaar": the use-case template, a story told in big panels.
import { Button } from "@/components/ui/button";
import { agents, fleet, install, useCases } from "../content.ts";
import { Chip, CopyTicket, Footer, Nav, vendorColor } from "./parts.tsx";

export function UseCase() {
  return (
    <div className="overflow-x-clip">
      <Nav />
      <main className="mx-auto max-w-[1240px] px-6">
        <section className="pt-12 pb-16">
          <a href="/proto/c#use-cases" className="text-sm text-muted-foreground hover:text-foreground">Use cases</a>
          <h1 className="mt-4 max-w-4xl font-display text-[52px] leading-[0.98] font-extrabold tracking-[-0.045em] text-balance sm:text-[76px]">
            {fleet.title}
          </h1>
          <p className="mt-6 max-w-2xl text-lg text-muted-foreground">{fleet.short}</p>
        </section>

        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {agents.map((a) => (
            <div key={a.handle} className="relative overflow-hidden rounded-3xl bg-card p-6">
              <div className="absolute -top-10 -right-10 size-28 rounded-full opacity-30 blur-2xl" style={{ background: vendorColor[a.vendor] }} />
              <p className="text-sm text-muted-foreground">{a.machine}</p>
              <div className="mt-6"><Chip handle={a.handle} vendor={a.vendor} /></div>
              <p className="mt-6 font-display text-2xl font-bold tracking-tight">{a.task ?? (a.state === "waiting" ? "Waiting" : "Idle")}</p>
              <p className="text-sm text-muted-foreground">{a.lease ?? (a.state === "waiting" ? "for its Inbox" : "ready for a Task")}</p>
            </div>
          ))}
        </section>

        <section className="grid gap-8 pt-24 lg:grid-cols-2">
          <div className="rounded-[2rem] border border-border p-10">
            <h2 className="font-display text-3xl font-bold tracking-tight">Before</h2>
            <ul className="mt-6 space-y-4 text-lg text-muted-foreground">
              {fleet.pains.map((p) => <li key={p}>{p}</li>)}
            </ul>
          </div>
          <div className="rounded-[2rem] bg-card p-10">
            <h2 className="font-display text-3xl font-bold tracking-tight">With Batzar</h2>
            <dl className="mt-6 space-y-5">
              {fleet.answers.map((a) => (
                <div key={a.term}>
                  <dt className="font-display text-xl font-bold text-primary">{a.term}</dt>
                  <dd className="mt-1 text-muted-foreground">{a.text}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section className="pt-24">
          <h2 className="font-display text-4xl font-extrabold tracking-[-0.04em]">Start with one machine, then the next</h2>
          <div className="mt-8 grid gap-5 md:grid-cols-2">
            <CopyTicket label="On each machine with a shell" text={install.curl} />
            <CopyTicket label="In each MCP client" text={install.mcp} />
          </div>
          <div className="mt-8 flex gap-3">
            <Button className="h-11 rounded-full px-6" render={<a href="/proto/c#waitlist" />}>Join the waitlist</Button>
            <Button variant="outline" className="h-11 rounded-full px-6" render={<a href="/setup" />}>Read the setup</Button>
          </div>
        </section>

        <section className="pt-24">
          <h2 className="text-sm text-muted-foreground">More ways in</h2>
          <div className="mt-4 flex flex-wrap gap-3">
            {useCases.filter((u) => u.slug !== "fleet").map((u) => (
              <span key={u.slug} className="rounded-full bg-card px-5 py-3 font-display text-lg font-semibold">{u.title}</span>
            ))}
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
