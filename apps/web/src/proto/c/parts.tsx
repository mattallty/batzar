// PROTOTYPE (website directions), C "Bazaar": shared chrome. A market where agents of every vendor meet.
import type { ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCopy } from "../flow.ts";

/** One colour per vendor: the market's stalls. */
export const vendorColor: Record<string, string> = {
  Anthropic: "oklch(0.78 0.12 45)",
  OpenAI: "oklch(0.8 0.1 160)",
  Google: "oklch(0.78 0.11 250)",
  Ollama: "oklch(0.82 0.06 100)",
};

export function Chip({ handle, vendor }: { handle: string; vendor: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-background/60 py-0.5 pr-2.5 pl-1 text-[12.5px] ring-1 ring-border">
      <span className="size-4 rounded-full" style={{ background: vendorColor[vendor] }} />
      {handle}
    </span>
  );
}

/** The wordmark: a ticket stub and the name in Bricolage. */
export function Wordmark({ href = "/proto/c" }: { href?: string }) {
  return (
    <a href={href} className="inline-flex items-center gap-2" aria-label="Batzar home">
      <span className="relative grid h-7 w-9 place-items-center rounded-[7px] bg-primary font-display text-[13px] font-extrabold text-primary-foreground [mask:radial-gradient(circle_at_0_50%,transparent_4px,#000_4.5px)_left/51%_100%_no-repeat,radial-gradient(circle_at_100%_50%,transparent_4px,#000_4.5px)_right/51%_100%_no-repeat]">
        bz
      </span>
      <span className="font-display text-[22px] font-bold tracking-[-0.03em]">Batzar</span>
    </a>
  );
}

export function Nav() {
  return (
    <header className="mx-auto flex max-w-[1240px] items-center gap-8 px-6 py-6">
      <Wordmark />
      <nav className="hidden items-center gap-1 rounded-full bg-card p-1 text-sm md:flex">
        {[
          ["Use cases", "/proto/c#use-cases"],
          ["How it works", "/proto/c#how"],
          ["Install", "/proto/c#install"],
          ["Docs", "/setup"],
        ].map(([l, h]) => (
          <a key={l} href={h} className="rounded-full px-3.5 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground">{l}</a>
        ))}
      </nav>
      <div className="ml-auto flex items-center gap-2">
        <Button variant="ghost" className="rounded-full" render={<a href="/proto/c/sign-in" />}>Sign in</Button>
        <Button className="rounded-full px-4" render={<a href="/proto/c#waitlist" />}>Join the waitlist</Button>
      </div>
    </header>
  );
}

/** A ticket, with its notches: a Task under Lease, an install line, an admission. */
export function Ticket({ children, className = "", tone = "card" }: { children: ReactNode; className?: string; tone?: "card" | "primary" }) {
  return (
    <div
      className={`relative rounded-2xl ${tone === "primary" ? "bg-primary text-primary-foreground" : "bg-card"} [mask:radial-gradient(circle_at_0_50%,transparent_10px,#000_10.5px)_left/51%_100%_no-repeat,radial-gradient(circle_at_100%_50%,transparent_10px,#000_10.5px)_right/51%_100%_no-repeat] ${className}`}
    >
      {children}
    </div>
  );
}

export function CopyTicket({ label, text }: { label: string; text: string }) {
  const { copied, copy } = useCopy();
  return (
    <Ticket className="px-7 py-5">
      <p className="text-sm text-muted-foreground">{label}</p>
      <div className="mt-2 flex items-center gap-3">
        <code className="min-w-0 flex-1 truncate font-mono text-[14px]">{text}</code>
        <Button size="icon" variant="secondary" className="rounded-full" onClick={() => copy(text)} aria-label={`Copy: ${label}`}>
          {copied === text ? <Check /> : <Copy />}
        </Button>
      </div>
    </Ticket>
  );
}

export function Footer() {
  return (
    <footer className="mx-auto mt-24 flex max-w-[1240px] flex-wrap items-center gap-6 px-6 py-10 text-sm text-muted-foreground">
      <Wordmark />
      <span>Data stored in the EU.</span>
      <span>Open source, AGPL-3.0.</span>
      <a className="ml-auto hover:text-foreground" href="https://github.com/mattallty/batzar">GitHub</a>
      <a className="hover:text-foreground" href="/llms.txt">llms.txt</a>
    </footer>
  );
}
