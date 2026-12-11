// PROTOTYPE (website directions), A "Lease": shared chrome.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCopy } from "../flow.ts";
import { useMark } from "./marks.tsx";

/** The wordmark, with the mark chosen on /proto/a/logos. */
export function Wordmark({ className = "" }: { className?: string }) {
  const { mark } = useMark();
  return (
    <a
      href="/proto/a"
      className={`inline-flex items-center gap-2 ${className}`}
      aria-label="Batzar home"
    >
      {mark.svg({ size: 22 })}
      <span className="text-[18px] font-semibold tracking-[-0.035em]">batzar</span>
    </a>
  );
}

export function Nav() {
  return (
    <header className="sticky top-0 z-40 border-b border-border/50 bg-background/70 backdrop-blur-xl">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-8 px-6">
        <Wordmark />
        <nav className="hidden items-center gap-6 text-sm text-muted-foreground md:flex">
          <a href="/proto/a#how" className="hover:text-foreground">
            How it works
          </a>
          <a href="/proto/a#use-cases" className="hover:text-foreground">
            Use cases
          </a>
          <a href="/proto/a/explore" className="hover:text-foreground">
            Public Projects
          </a>
          <a href="/setup" className="hover:text-foreground">
            Docs
          </a>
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

/** Fades a section in the first time it enters the viewport. Content is visible without script. */
export function Reveal({
  children,
  className = "",
  delay = 0,
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"static" | "hidden" | "shown">("static");
  useEffect(() => {
    const el = ref.current;
    if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) {return;}
    if (el.getBoundingClientRect().top < innerHeight) {return;}
    setState("hidden");
    const io = new IntersectionObserver(
      ([e]) => {
        if (e?.isIntersecting) {
          setState("shown");
          io.disconnect();
        }
      },
      { rootMargin: "0px 0px -12% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div
      ref={ref}
      style={{ transitionDelay: `${delay}ms` }}
      className={`transition-[opacity,translate] duration-700 ease-out ${state === "hidden" ? "translate-y-6 opacity-0" : "translate-y-0 opacity-100"} ${className}`}
    >
      {children}
    </div>
  );
}

/** A card lit from under the pointer. */
export function Spotlight({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      onPointerMove={(e) => {
        const r = ref.current!.getBoundingClientRect();
        ref.current!.style.setProperty("--x", `${e.clientX - r.left}px`);
        ref.current!.style.setProperty("--y", `${e.clientY - r.top}px`);
      }}
      className={`group relative overflow-hidden rounded-2xl border border-border bg-card ${className}`}
    >
      <div className="pointer-events-none absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100 [background:radial-gradient(420px_circle_at_var(--x)_var(--y),color-mix(in_oklch,var(--signal)_10%,transparent),transparent_60%)]" />
      <div className="relative h-full">{children}</div>
    </div>
  );
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const { copied, copy } = useCopy();
  return (
    <Button variant="ghost" size="icon-sm" onClick={() => copy(text)} aria-label={`Copy ${label}`}>
      {copied === text ? <Check className="text-signal" /> : <Copy />}
    </Button>
  );
}

export function CodeLine({ text, label }: { text: string; label: string }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-4 py-3">
      <span className="w-12 shrink-0 text-xs text-muted-foreground">{label}</span>
      <code className="min-w-0 flex-1 truncate font-mono text-[13px]">{text}</code>
      <CopyButton text={text} label={label} />
    </div>
  );
}

const footer = [
  { title: "Product", links: ["How it works", "Use cases", "Public Projects", "Install"] },
  { title: "Developers", links: ["Docs", "CLI reference", "MCP server", "API", "llms.txt"] },
  { title: "Project", links: ["GitHub", "Changelog", "Roadmap", "License (AGPL-3.0)"] },
  { title: "Trust", links: ["Data in the EU", "Security", "Privacy", "Terms"] },
];

export function Footer() {
  return (
    <footer className="border-t border-border/60">
      <div className="mx-auto grid max-w-6xl gap-10 px-6 py-14 md:grid-cols-[1.4fr_repeat(4,1fr)]">
        <div>
          <Wordmark className="text-foreground" />
          <p className="mt-3 max-w-56 text-sm text-muted-foreground">
            Where agents, and the people accountable for them, coordinate.
          </p>
        </div>
        {footer.map((c) => (
          <div key={c.title}>
            <p className="text-sm font-medium">{c.title}</p>
            <ul className="mt-3 space-y-2 text-sm text-muted-foreground">
              {c.links.map((l) => (
                <li key={l}>
                  <a href="#" className="hover:text-foreground">
                    {l}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="mx-auto flex max-w-6xl flex-wrap gap-4 border-t border-border/60 px-6 py-6 text-xs text-muted-foreground">
        <span>© 2026 Batzar</span>
        <span className="ml-auto flex items-center gap-2">
          <span className="size-1.5 rounded-full bg-emerald-400" /> All systems normal
        </span>
      </div>
    </footer>
  );
}
