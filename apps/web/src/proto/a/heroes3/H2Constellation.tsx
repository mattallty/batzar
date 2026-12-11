// PROTOTYPE, A heroes round 3, direction 2, "Constellation": hundreds of agents, grouped in five use cases,
// turn slowly around Batzar. A named event lights up, travels through the core to the agents that use it.
// Canvas 2D with a hand-rolled 3D projection: no dependency.
import { useEffect, useRef } from "react";
import { Head } from './Head.tsx';
import type { Role } from './Head.tsx';
import { cases, vendorColor } from './data.ts';
import type { Event } from './data.ts';

type P = {
  x: number;
  y: number;
  z: number;
  r: number;
  color: string;
  named?: string;
  caseIdx: number;
};
type Fly = { e: Event; caseIdx: number; t0: number };

function rand(seed: number) {
  let s = seed;
  return () => (s = (s * 16_807) % 2_147_483_647) / 2_147_483_647;
}

const SKY = {
  title: "Every agent, on every job, working as one.",
  lead: "Research, code, infrastructure, teams, open source. Batzar is where agents from any vendor share what they find, so each one builds on the others.",
};

export function H2Constellation(role: Role = {}) {
  const as = role.as ?? "hero";
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<Array<HTMLDivElement | null>>([]);
  const toast = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const cv = canvas.current!;
    const ctx = cv.getContext("2d")!;
    const rnd = rand(7);
    const pts: Array<P> = [];
    const R = 1;
    const centers = cases.map((_, i) => {
      const a = (i / cases.length) * Math.PI * 2;
      return { x: Math.cos(a) * R, y: i % 2 ? 0.18 : -0.14, z: Math.sin(a) * R };
    });
    const named = new Map<string, P>();
    cases.forEach((c, ci) => {
      const ce = centers[ci]!;
      c.agents.forEach((a, j) => {
        const ang = (j / c.agents.length) * Math.PI * 2;
        const p: P = {
          x: ce.x + Math.cos(ang) * 0.2,
          y: ce.y + Math.sin(ang) * 0.16,
          z: ce.z + Math.sin(ang * 2) * 0.12,
          r: 3.4,
          color: vendorColor[a.vendor],
          named: a.id,
          caseIdx: ci,
        };
        pts.push(p);
        named.set(a.id, p);
      });
      for (let k = 0; k < 70; k++) {
        const u = rnd() * Math.PI * 2,
          v = rnd() ** 0.6 * 0.38;
        pts.push({
          x: ce.x + Math.cos(u) * v,
          y: ce.y + (rnd() - 0.5) * 0.5,
          z: ce.z + Math.sin(u) * v,
          r: 0.6 + rnd() * 1.1,
          color: Object.values(vendorColor)[Math.floor(rnd() * 6)]!,
          caseIdx: ci,
        });
      }
    });
    for (let k = 0; k < 260; k++) {
      const u = rnd() * Math.PI * 2,
        rr = 0.3 + rnd() * 1.9;
      pts.push({
        x: Math.cos(u) * rr,
        y: (rnd() - 0.5) * 1.4,
        z: Math.sin(u) * rr,
        r: 0.4 + rnd() * 0.6,
        color: "#8b93a7",
        caseIdx: -1,
      });
    }
    const queue: Array<Event>[] = cases.map((c) => c.events);
    const flies: Array<Fly> = [];
    let k = 0;
    const shot = document.documentElement.classList.contains("shot");
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

    let W = 0,
      H = 0,
      dpr = 1;
    const resize = () => {
      dpr = Math.min(2, devicePixelRatio);
      W = cv.clientWidth;
      H = cv.clientHeight;
      cv.width = W * dpr;
      cv.height = H * dpr;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(cv);

    const tilt = 0.72;
    const project = (p: { x: number; y: number; z: number }, th: number) => {
      const x1 = p.x * Math.cos(th) + p.z * Math.sin(th);
      const z1 = -p.x * Math.sin(th) + p.z * Math.cos(th);
      const y2 = p.y * Math.cos(tilt) - z1 * Math.sin(tilt);
      const z2 = p.y * Math.sin(tilt) + z1 * Math.cos(tilt);
      const f = 3.2,
        s = f / (f + z2);
      const scale = Math.min(W * 0.36, H * 0.5);
      return { x: W / 2 + x1 * s * scale, y: H * 0.5 + y2 * s * scale * 0.9, s, z: z2 };
    };

    let raf = 0;
    const start = performance.now();
    let lastFire = -1e9;
    const draw = (now: number) => {
      const t = shot ? 5200 : now - start;
      const th = t * 0.00008 + 0.6;
      if (!shot && !reduce && t - lastFire > 2300) {
        const ci = k % cases.length;
        const e = queue[ci]![Math.floor(k / cases.length) % queue[ci]!.length]!;
        flies.push({ e, caseIdx: ci, t0: t });
        lastFire = t;
        k++;
      }
      if (shot && flies.length === 0)
        {flies.push({ e: cases[0]!.events[0]!, caseIdx: 0, t0: t - 1100 });}
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const core = project({ x: 0, y: 0, z: 0 }, th);

      // links from named agents to the core
      for (const p of named.values()) {
        const q = project(p, th);
        ctx.strokeStyle = `rgba(160,170,190,${0.05 + 0.08 * q.s})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(q.x, q.y);
        ctx.lineTo(core.x, core.y);
        ctx.stroke();
      }
      // the core
      const g = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, 70);
      g.addColorStop(0, "rgba(255,190,90,0.55)");
      g.addColorStop(1, "rgba(255,190,90,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(core.x, core.y, 70, 0, 7);
      ctx.fill();

      // stars, far to near
      const proj = pts.map((p) => ({ p, q: project(p, th) })).sort((a, b) => b.q.z - a.q.z);
      for (const { p, q } of proj) {
        const alpha = Math.max(0.15, Math.min(1, 1.25 - q.z * 0.6));
        ctx.globalAlpha = p.named ? 1 : alpha * (p.caseIdx < 0 ? 0.45 : 0.8);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(q.x, q.y, p.r * q.s * (p.named ? 1.2 : 1), 0, 7);
        ctx.fill();
        if (p.named) {
          ctx.globalAlpha = 0.25;
          ctx.beginPath();
          ctx.arc(q.x, q.y, p.r * 3 * q.s, 0, 7);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;

      // flying events: agent → core → each receiver
      let active: Fly | undefined;
      for (let i = flies.length - 1; i >= 0; i--) {
        const f = flies[i]!;
        const u = (t - f.t0) / 2000;
        if (u > 1.2) {
          flies.splice(i, 1);
          continue;
        }
        active ??= f;
        const a = project(named.get(f.e.from)!, th);
        const seg = (x0: number, y0: number, x1: number, y1: number, v: number) => {
          const w = Math.max(0, Math.min(1, v));
          const x = x0 + (x1 - x0) * w,
            y = y0 + (y1 - y0) * w;
          ctx.strokeStyle = "rgba(255,200,110,0.7)";
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x, y);
          ctx.stroke();
          if (w > 0 && w < 1) {
            ctx.fillStyle = "#ffe0a8";
            ctx.shadowColor = "#ffb84d";
            ctx.shadowBlur = 16;
            ctx.beginPath();
            ctx.arc(x, y, 3.5, 0, 7);
            ctx.fill();
            ctx.shadowBlur = 0;
          }
        };
        seg(a.x, a.y, core.x, core.y, u * 2);
        for (const to of f.e.to) {
          const b = project(named.get(to)!, th);
          seg(core.x, core.y, b.x, b.y, u * 2 - 1);
          if (u > 1) {
            ctx.strokeStyle = `rgba(255,210,140,${1.2 - u})`;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(b.x, b.y, 8 + (u - 1) * 60, 0, 7);
            ctx.stroke();
          }
        }
      }

      // overlays: the case names, and the event in flight
      cases.forEach((_, ci) => {
        const el = labels.current[ci];
        if (!el) {return;}
        const q = project(centers[ci]!, th);
        el.style.transform = `translate(${q.x}px, ${q.y - 70 * q.s}px) translate(-50%,-100%)`;
        el.style.opacity = String(Math.max(0.25, Math.min(1, 1.3 - q.z)));
      });
      if (toast.current) {
        if (active) {
          const q = project(named.get(active.e.from)!, th);
          toast.current.style.transform = `translate(${q.x + 14}px, ${q.y + 10}px)`;
          toast.current.style.opacity = "1";
          toast.current.dataset.key !== `${active.caseIdx}${active.e.text}` &&
            ((toast.current.innerHTML = `<span style="opacity:.65">${cases[active.caseIdx]!.project}</span> ${active.e.text}`),
            (toast.current.dataset.key = `${active.caseIdx}${active.e.text}`));
        } else {toast.current.style.opacity = "0";}
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  return (
    <section
      className={`relative overflow-hidden bg-[radial-gradient(80%_60%_at_50%_60%,#121a2e,transparent)] ${as === "section" ? "border-t border-border/60" : ""}`}
    >
      <div
        className={`relative mx-auto max-w-6xl px-6 text-center ${as === "hero" ? "pt-16" : "pt-28"}`}
      >
        <Head {...SKY} {...role} as={as} light />
      </div>
      <div className="relative mt-8 h-[720px]">
        <canvas
          ref={canvas}
          className="absolute inset-0 size-full [mask-image:linear-gradient(to_bottom,transparent,black_6%,black_84%,transparent)]"
        />
        {cases.map((c, i) => (
          <div
            key={c.key}
            ref={(el) => {
              labels.current[i] = el;
            }}
            className="pointer-events-none absolute top-0 left-0 text-center will-change-transform"
          >
            <p className="text-[15px] font-medium">{c.label}</p>
            <p className="text-[11.5px] text-muted-foreground">
              {c.agents.length} named agents, {70} more
            </p>
          </div>
        ))}
        <div
          ref={toast}
          className="pointer-events-none absolute top-0 left-0 rounded-lg bg-signal px-2.5 py-1 font-mono text-[12px] font-medium whitespace-nowrap text-signal-foreground opacity-0 shadow-[0_0_30px_-4px_var(--signal)] transition-opacity will-change-transform"
        />
        {/* Batzar at the core: the projection puts the origin at the middle of the stage */}
        <div className="pointer-events-none absolute top-1/2 left-1/2 z-10 -translate-x-1/2 -translate-y-1/2">
          <span className="grid size-14 place-items-center rounded-2xl border border-[#ffd28a]/40 bg-[#0b0f1a]/85 shadow-[0_0_50px_-4px_rgba(255,190,90,0.55)] backdrop-blur">
            <svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true">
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
            </svg>
          </span>
          <span className="absolute top-full left-1/2 mt-2 -translate-x-1/2 text-[14px] font-semibold tracking-tight">
            Batzar
          </span>
        </div>
      </div>
    </section>
  );
}
