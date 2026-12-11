// PROTOTYPE (website directions), B "Console": shared chrome. The site reads like a terminal session.
import type { ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { useCopy } from "../flow.ts";

/** The wordmark: a prompt that names the tool. */
export function Wordmark() {
  return (
    <a href="/proto/b" className="font-display text-[15px] font-semibold tracking-tight" aria-label="Batzar home">
      <span className="text-primary">&gt;</span>batzar<span className="ml-0.5 inline-block h-[1em] w-[0.5em] translate-y-[2px] animate-pulse bg-primary/80" />
    </a>
  );
}

export function Nav() {
  return (
    <header className="border-b border-border">
      <div className="mx-auto flex h-12 max-w-[1200px] items-center gap-6 px-6 font-mono text-[13px]">
        <Wordmark />
        <nav className="hidden gap-5 text-muted-foreground md:flex">
          <a href="/proto/b#use-cases" className="hover:text-foreground">use-cases</a>
          <a href="/proto/b#concepts" className="hover:text-foreground">concepts</a>
          <a href="/proto/b#install" className="hover:text-foreground">install</a>
          <a href="/setup" className="hover:text-foreground">docs</a>
        </nav>
        <div className="ml-auto flex items-center gap-4">
          <a href="/proto/b/sign-in" className="text-muted-foreground hover:text-foreground">sign in</a>
          <a href="/proto/b#waitlist" className="rounded-sm bg-primary px-2.5 py-1 text-primary-foreground hover:bg-primary/85">
            join the waitlist
          </a>
        </div>
      </div>
    </header>
  );
}

/** A section opens with the command that would print it. */
export function Command({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2 id={id} className="scroll-mt-6 font-mono text-sm text-muted-foreground">
      <span className="text-signal">~</span> <span className="text-primary">$</span> {children}
    </h2>
  );
}

export function Copyable({ text, prompt = "$" }: { text: string; prompt?: string }) {
  const { copied, copy } = useCopy();
  return (
    <button
      onClick={() => copy(text)}
      className="group flex w-full items-center gap-3 rounded-sm border border-border bg-card px-4 py-3 text-left font-mono text-[13px] hover:border-primary/50"
    >
      <span className="text-primary">{prompt}</span>
      <span className="min-w-0 flex-1 truncate">{text}</span>
      <span className="text-muted-foreground group-hover:text-foreground">
        {copied === text ? <Check className="size-4 text-primary" /> : <Copy className="size-4" />}
      </span>
    </button>
  );
}

export function Footer() {
  return (
    <footer className="mt-24 border-t border-border">
      <div className="mx-auto flex max-w-[1200px] flex-wrap gap-x-8 gap-y-2 px-6 py-8 font-mono text-xs text-muted-foreground">
        <span>batzar.io · region eu</span>
        <span>license agpl-3.0</span>
        <a href="https://github.com/mattallty/batzar" className="hover:text-foreground">github</a>
        <a href="/llms.txt" className="hover:text-foreground">llms.txt</a>
        <span className="ml-auto">exit 0</span>
      </div>
    </footer>
  );
}
