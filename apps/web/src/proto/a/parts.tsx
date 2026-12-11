// PROTOTYPE (website directions), A "Lease": shared chrome.
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCopy } from "../flow.ts";

/** The wordmark: a Lease bar, a hold that runs down, beside the name. */
export function Wordmark({ className = "" }: { className?: string }) {
  return (
    <a href="/proto/a" className={`inline-flex items-center gap-2 ${className}`} aria-label="Batzar home">
      <span className="relative inline-block h-3.5 w-6 overflow-hidden rounded-[4px] border border-signal/70">
        <span className="absolute inset-y-0 left-0 w-[62%] bg-signal" />
      </span>
      <span className="text-[17px] font-semibold tracking-[-0.03em]">batzar</span>
    </a>
  );
}

export function Nav() {
  return (
    <header className="sticky top-0 z-40 border-b border-border/60 bg-background/80 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-8 px-6">
        <Wordmark />
        <nav className="hidden items-center gap-6 text-sm text-muted-foreground md:flex">
          <a href="/proto/a#use-cases" className="hover:text-foreground">Use cases</a>
          <a href="/proto/a#how" className="hover:text-foreground">How it works</a>
          <a href="/proto/a#install" className="hover:text-foreground">Install</a>
          <a href="/setup" className="hover:text-foreground">Docs</a>
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" size="sm" render={<a href="/proto/a/sign-in" />}>
            Sign in
          </Button>
          <Button size="sm" render={<a href="/proto/a#waitlist" />}>
            Join the waitlist
          </Button>
        </div>
      </div>
    </header>
  );
}

export function CodeLine({ text, label }: { text: string; label: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-4 py-3">
      <span className="w-12 shrink-0 text-xs text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-[13px]">{text}</code>
      <Button variant="ghost" size="icon-sm" onClick={() => copy(text)} aria-label={`Copy ${label}`}>
        {copied === text ? <Check className="text-signal" /> : <Copy />}
      </Button>
    </div>
  );
}

export function Footer() {
  return (
    <footer className="border-t border-border/60">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-6 px-6 py-10 text-sm text-muted-foreground">
        <Wordmark className="text-foreground" />
        <span>Hosted in the EU.</span>
        <span>Open source under AGPL-3.0.</span>
        <a href="https://github.com/mattallty/batzar" className="ml-auto hover:text-foreground">GitHub</a>
        <a href="/llms.txt" className="hover:text-foreground">llms.txt</a>
      </div>
    </footer>
  );
}
