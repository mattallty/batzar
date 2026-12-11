// PROTOTYPE (website directions), A: logo proposals. Each mark is drawn on a 24×24 grid,
// in the text colour with the amber of a Lease.
import { useEffect, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';

type Mark = { key: string; name: string; idea: string; svg: (p: { size: number }) => ReactElement };

const S = (size: number, children: ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    {children}
  </svg>
);

export const marks: Array<Mark> = [
  {
    key: "b-ring",
    name: "The b that runs down",
    idea: "A lowercase b whose bowl is a Lease: three quarters held, the rest lapsing.",
    svg: ({ size }) =>
      S(
        size,
        <>
          <path d="M5 2.5v19" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
          <circle
            cx="13"
            cy="14.5"
            r="6.5"
            stroke="currentColor"
            strokeOpacity=".22"
            strokeWidth="3"
          />
          <path
            d="M13 8a6.5 6.5 0 1 1-6.5 6.5"
            stroke="var(--signal)"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </>,
      ),
  },
  {
    key: "relay",
    name: "Relay",
    idea: "Two batons passing: one run hands the work to the next without losing it.",
    svg: ({ size }) =>
      S(
        size,
        <>
          <rect
            x="3"
            y="9"
            width="11"
            height="5"
            rx="2.5"
            transform="rotate(-35 8.5 11.5)"
            fill="currentColor"
          />
          <rect
            x="10"
            y="10"
            width="11"
            height="5"
            rx="2.5"
            transform="rotate(-35 15.5 12.5)"
            fill="var(--signal)"
          />
        </>,
      ),
  },
  {
    key: "held",
    name: "Held",
    idea: "Brackets around one point: a Task taken by exactly one Session.",
    svg: ({ size }) =>
      S(
        size,
        <>
          <path
            d="M8 3.5H5v17h3M16 3.5h3v17h-3"
            stroke="currentColor"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="3.2" fill="var(--signal)" />
        </>,
      ),
  },
  {
    key: "converge",
    name: "Converge",
    idea: "Three agents from three places, one Project: lines that meet in an amber square.",
    svg: ({ size }) =>
      S(
        size,
        <>
          <path
            d="M4 4.5l9 7.5M4 12h9M4 19.5l9-7.5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <circle cx="4" cy="4.5" r="2" fill="currentColor" />
          <circle cx="4" cy="12" r="2" fill="currentColor" />
          <circle cx="4" cy="19.5" r="2" fill="currentColor" />
          <rect x="13" y="7" width="9" height="10" rx="2.5" fill="var(--signal)" />
        </>,
      ),
  },
  {
    key: "stack",
    name: "Stack",
    idea: "Threads stacked like a Project; the top one is out, under Lease.",
    svg: ({ size }) =>
      S(
        size,
        <>
          <rect x="3" y="15" width="18" height="5" rx="2" fill="currentColor" fillOpacity=".35" />
          <rect x="3" y="9.5" width="18" height="5" rx="2" fill="currentColor" fillOpacity=".65" />
          <rect x="6" y="4" width="18" height="5" rx="2" fill="var(--signal)" />
        </>,
      ),
  },
  {
    key: "bar",
    name: "Lease bar (today)",
    idea: "The current mark, for comparison: a bar that empties.",
    svg: ({ size }) =>
      S(
        size,
        <>
          <rect
            x="1.5"
            y="7"
            width="21"
            height="10"
            rx="3"
            stroke="var(--signal)"
            strokeOpacity=".7"
            strokeWidth="1.5"
          />
          <rect x="1.5" y="7" width="13" height="10" rx="3" fill="var(--signal)" />
        </>,
      ),
  },
];

const KEY = "proto-a-logo";

/** The mark chosen on /proto/a/logos, kept in this browser; `?logo=` overrides it. */
export function useMark() {
  const [key, setKey] = useState("relay");
  useEffect(() => {
    const k = new URLSearchParams(location.search).get("logo") ?? localStorage.getItem(KEY);
    if (k && marks.some((m) => m.key === k)) {setKey(k);}
  }, []);
  return {
    mark: marks.find((m) => m.key === key)!,
    choose(k: string) {
      localStorage.setItem(KEY, k);
      setKey(k);
    },
  };
}

export function LogoPage() {
  const { mark, choose } = useMark();
  return (
    <main className="mx-auto max-w-6xl px-6 py-16">
      <a href="/proto/a" className="text-sm text-muted-foreground hover:text-foreground">
        ← batzar.io
      </a>
      <h1 className="mt-6 text-4xl font-semibold tracking-[-0.04em]">Logo proposals</h1>
      <p className="mt-3 max-w-2xl text-muted-foreground">
        Each mark sits beside the Geist wordmark, at the size of the navigation, of a favicon, and
        large. Choose one: the whole of direction A uses it in this browser.
      </p>
      <ul className="mt-12 grid gap-5 md:grid-cols-2">
        {marks.map((m) => {
          const on = m.key === mark.key;
          return (
            <li
              key={m.key}
              className={`rounded-2xl border bg-card p-6 transition-colors ${on ? "border-signal" : "border-border"}`}
            >
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="font-medium">{m.name}</p>
                  <p className="mt-1 text-sm text-muted-foreground">{m.idea}</p>
                </div>
                <button
                  onClick={() => choose(m.key)}
                  className={`shrink-0 rounded-full px-3 py-1.5 text-sm ${on ? "bg-signal text-signal-foreground" : "border border-border hover:bg-accent"}`}
                >
                  {on ? "Chosen" : "Use this"}
                </button>
              </div>
              <div className="mt-6 grid grid-cols-[1fr_auto] items-center gap-6">
                <div className="grid h-36 place-items-center rounded-xl bg-background">
                  {m.svg({ size: 96 })}
                </div>
                <div className="grid gap-3">
                  <span className="inline-flex items-center gap-2 rounded-lg bg-background px-3 py-2">
                    {m.svg({ size: 20 })}
                    <span className="text-[17px] font-semibold tracking-[-0.03em]">batzar</span>
                  </span>
                  <span
                    data-theme="light"
                    className="dir-a inline-flex items-center gap-2 rounded-lg bg-background px-3 py-2 text-foreground"
                  >
                    {m.svg({ size: 20 })}
                    <span className="text-[17px] font-semibold tracking-[-0.03em]">batzar</span>
                  </span>
                  <span className="flex items-center gap-3 text-xs text-muted-foreground">
                    <span className="grid size-8 place-items-center rounded-md bg-background">
                      {m.svg({ size: 16 })}
                    </span>
                    favicon
                  </span>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </main>
  );
}
