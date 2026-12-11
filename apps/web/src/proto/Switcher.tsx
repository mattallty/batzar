// PROTOTYPE (website directions): the floating bar that is not part of any design.
// ← and → switch direction on the same page; the chips switch page or the page's state.
import { useEffect } from "react";
import { directions, pages as common } from "./content.ts";

// Direction A has more pages since the second round.
const onlyA = [
  { path: "/heroes", name: "Heroes" },
  { path: "/heroes-b", name: "Heroes 2" },
  { path: "/heroes-c", name: "Heroes 3" },
  { path: "/explore", name: "Public Projects" },
  { path: "/p/batzar", name: "A Project" },
  { path: "/logos", name: "Logos" },
];

type State = { param: string; value: string; label: string };

export function Switcher({ dir, page, states = [], query = "" }: { dir: string; page: string; states?: State[]; query?: string }) {
  const i = directions.findIndex((d) => d.key === dir);
  const prev = directions[(i + directions.length - 1) % directions.length]!;
  const next = directions[(i + 1) % directions.length]!;
  const params = new URLSearchParams(query);
  const pages = dir === "a" ? [...common, ...onlyA] : common;
  const go2 = (k: string) => (location.href = `/proto/${k}${k === "a" || common.some((p) => p.path === page) ? page : ""}${query}`);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, [contenteditable]")) return;
      if (e.key === "ArrowLeft") go2(prev.key);
      if (e.key === "ArrowRight") go2(next.key);
    }
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  const pill = "rounded-full px-2.5 py-1 text-[12px] leading-none transition-colors";
  return (
    <div
      style={{ fontFamily: "system-ui, sans-serif" }}
      className="fixed bottom-4 left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-2xl border border-white/15 bg-[#fafafa] p-1.5 text-[#111] shadow-[0_8px_30px_rgba(0,0,0,0.45)]"
    >
      <span className="px-2 text-[11px] font-semibold text-[#c2410c]">Prototype</span>
      <button className={`${pill} hover:bg-black/10`} onClick={() => go2(prev.key)} aria-label="Previous direction">
        ←
      </button>
      <span className="min-w-28 text-center text-[13px] font-semibold">
        {dir.toUpperCase()} · {directions[i]?.name}
      </span>
      <button className={`${pill} hover:bg-black/10`} onClick={() => go2(next.key)} aria-label="Next direction">
        →
      </button>
      <span className="mx-1 h-5 w-px bg-black/15" />
      {pages.map((p) => (
        <a
          key={p.path}
          href={`/proto/${dir}${p.path}`}
          className={`${pill} ${p.path === page ? "bg-[#111] text-white" : "hover:bg-black/10"}`}
        >
          {p.name}
        </a>
      ))}
      {states.length > 0 && <span className="mx-1 h-5 w-px bg-black/15" />}
      {states.map((s) => {
        const on = params.get(s.param) === s.value || (!params.has(s.param) && s === states.find((x) => x.param === s.param));
        const q = new URLSearchParams(query);
        q.set(s.param, s.value);
        return (
          <a
            key={s.param + s.value}
            href={`/proto/${dir}${page}?${q}`}
            className={`${pill} ${on ? "bg-[#c2410c] text-white" : "hover:bg-black/10"}`}
          >
            {s.label}
          </a>
        );
      })}
    </div>
  );
}
