import { useEffect, useRef } from "react";
import { Mark } from "@/components/batzar/wordmark";
import { useMotion } from "./motion.ts";
import { scenes } from "./scenes.ts";
import type { SceneEvent, Vendor } from "./scenes.ts";

/** A dot of the sky: a named agent of a scene, one of the crowd around it, or a far star. */
interface Star {
  x: number;
  y: number;
  z: number;
  r: number;
  vendor: Vendor | "far";
  named?: string;
}

const vendors: Array<Vendor> = ["anthropic", "openai", "google", "meta", "mistral", "local"];
/** The dots around each scene's named agents. */
const CROWD = 70;
const FAR_STARS = 260;
/** How long an event takes to reach the core, then its receivers. */
const FLIGHT_MS = 2000;
const EVERY_MS = 2300;
const TILT = 0.72;

/** A small, seeded generator, so that the sky is the same at every visit. */
function seeded(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 16_807) % 2_147_483_647) / 2_147_483_647;
}

function sky() {
  const random = seeded(7);
  const stars: Array<Star> = [];
  const named = new Map<string, Star>();
  const centres = scenes.map((_, i) => {
    const a = (i / scenes.length) * Math.PI * 2;
    return { x: Math.cos(a), y: i % 2 ? 0.18 : -0.14, z: Math.sin(a) };
  });
  scenes.forEach((scene, i) => {
    const c = centres[i] ?? { x: 0, y: 0, z: 0 };
    scene.agents.forEach((a, j) => {
      const angle = (j / scene.agents.length) * Math.PI * 2;
      const star: Star = {
        x: c.x + Math.cos(angle) * 0.2,
        y: c.y + Math.sin(angle) * 0.16,
        z: c.z + Math.sin(angle * 2) * 0.12,
        r: 3.4,
        vendor: a.vendor,
        named: a.id,
      };
      stars.push(star);
      named.set(a.id, star);
    });
    for (let k = 0; k < CROWD; k++) {
      const u = random() * Math.PI * 2;
      const v = random() ** 0.6 * 0.38;
      stars.push({
        x: c.x + Math.cos(u) * v,
        y: c.y + (random() - 0.5) * 0.5,
        z: c.z + Math.sin(u) * v,
        r: 0.6 + random() * 1.1,
        vendor: vendors[Math.floor(random() * vendors.length)] ?? "local",
      });
    }
  });
  for (let k = 0; k < FAR_STARS; k++) {
    const u = random() * Math.PI * 2;
    const r = 0.3 + random() * 1.9;
    stars.push({
      x: Math.cos(u) * r,
      y: (random() - 0.5) * 1.4,
      z: Math.sin(u) * r,
      r: 0.4 + random() * 0.6,
      vendor: "far",
    });
  }
  return { stars, named, centres };
}

/**
 * Hundreds of agents, gathered in the five scenes, turning slowly around Batzar. An event lights
 * up, travels through the core to the agents that use it, and its text follows it. Drawn on a
 * canvas with a hand-rolled projection, in the colours of the design system's tokens. With reduced
 * motion the sky stands still and no event travels.
 */
export function Constellation() {
  const motion = useMotion();
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<Array<HTMLDivElement | null>>([]);
  const toast = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const cv = canvas.current;
    const ctx = cv?.getContext("2d");
    if (cv === null || cv === undefined || ctx === null || ctx === undefined) {
      return;
    }
    const { stars, named, centres } = sky();
    const css = getComputedStyle(cv);
    const token = (name: string) => css.getPropertyValue(name).trim();
    const colour: Record<Star["vendor"], string> = {
      far: token("--muted-foreground"),
      anthropic: token("--color-vendor-anthropic"),
      openai: token("--color-vendor-openai"),
      google: token("--color-vendor-google"),
      meta: token("--color-vendor-meta"),
      mistral: token("--color-vendor-mistral"),
      local: token("--color-vendor-local"),
    };
    const lease = token("--lease");
    const border = token("--muted-foreground");

    let width = 0;
    let height = 0;
    let ratio = 1;
    const resize = () => {
      ratio = Math.min(2, devicePixelRatio);
      width = cv.clientWidth;
      height = cv.clientHeight;
      cv.width = width * ratio;
      cv.height = height * ratio;
    };

    const project = (p: { x: number; y: number; z: number }, turn: number) => {
      const x1 = p.x * Math.cos(turn) + p.z * Math.sin(turn);
      const z1 = -p.x * Math.sin(turn) + p.z * Math.cos(turn);
      const y2 = p.y * Math.cos(TILT) - z1 * Math.sin(TILT);
      const z2 = p.y * Math.sin(TILT) + z1 * Math.cos(TILT);
      const s = 3.2 / (3.2 + z2);
      const scale = Math.min(width * 0.4, height * 0.5);
      return { x: width / 2 + x1 * s * scale, y: height / 2 + y2 * s * scale * 0.9, s, z: z2 };
    };
    const at = (id: string, turn: number) => project(named.get(id) ?? { x: 0, y: 0, z: 0 }, turn);

    type Flight = { event: SceneEvent; scene: number; start: number };
    const flights: Array<Flight> = [];
    let fired = 0;
    let lastFire = -Infinity;
    let frame = 0;
    const began = performance.now();

    const line = (x0: number, y0: number, x1: number, y1: number, progress: number) => {
      const w = Math.max(0, Math.min(1, progress));
      const x = x0 + (x1 - x0) * w;
      const y = y0 + (y1 - y0) * w;
      ctx.globalAlpha = 0.7;
      ctx.strokeStyle = lease;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x, y);
      ctx.stroke();
      if (w > 0 && w < 1) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = lease;
        ctx.shadowColor = lease;
        ctx.shadowBlur = 16;
        ctx.beginPath();
        ctx.arc(x, y, 3.5, 0, 7);
        ctx.fill();
        ctx.shadowBlur = 0;
      }
    };

    const draw = (now: number) => {
      const t = motion ? now - began : 0;
      const turn = t * 0.00008 + 0.6;
      if (motion && t - lastFire > EVERY_MS) {
        const scene = fired % scenes.length;
        const events = scenes[scene]?.events ?? [];
        const event = events[Math.floor(fired / scenes.length) % events.length];
        if (event !== undefined) {
          flights.push({ event, scene, start: t });
        }
        lastFire = t;
        fired++;
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const core = project({ x: 0, y: 0, z: 0 }, turn);

      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      for (const id of named.keys()) {
        const q = at(id, turn);
        ctx.globalAlpha = 0.08 + 0.12 * q.s;
        ctx.beginPath();
        ctx.moveTo(q.x, q.y);
        ctx.lineTo(core.x, core.y);
        ctx.stroke();
      }

      const glow = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, 70);
      try {
        glow.addColorStop(0, lease);
      } catch {
        // A browser that cannot read the token's colour space draws the core without its glow.
      }
      glow.addColorStop(1, "transparent");
      ctx.globalAlpha = 0.5;
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(core.x, core.y, 70, 0, 7);
      ctx.fill();

      // Far to near.
      const placed = stars
        .map((star) => ({ star, q: project(star, turn) }))
        .sort((a, b) => b.q.z - a.q.z);
      for (const { star, q } of placed) {
        const depth = Math.max(0.15, Math.min(1, 1.25 - q.z * 0.6));
        ctx.globalAlpha =
          star.named === undefined ? depth * (star.vendor === "far" ? 0.45 : 0.8) : 1;
        ctx.fillStyle = colour[star.vendor];
        ctx.beginPath();
        ctx.arc(q.x, q.y, star.r * q.s * (star.named === undefined ? 1 : 1.2), 0, 7);
        ctx.fill();
        if (star.named !== undefined) {
          ctx.globalAlpha = 0.25;
          ctx.beginPath();
          ctx.arc(q.x, q.y, star.r * 3 * q.s, 0, 7);
          ctx.fill();
        }
      }

      // Events in flight: agent, core, then each receiver.
      let shown: Flight | undefined;
      for (let i = flights.length - 1; i >= 0; i--) {
        const flight = flights[i];
        if (flight === undefined) {
          continue;
        }
        const u = (t - flight.start) / FLIGHT_MS;
        if (u > 1.2) {
          flights.splice(i, 1);
          continue;
        }
        shown ??= flight;
        const from = at(flight.event.from, turn);
        line(from.x, from.y, core.x, core.y, u * 2);
        for (const to of flight.event.to) {
          const q = at(to, turn);
          line(core.x, core.y, q.x, q.y, u * 2 - 1);
          if (u > 1) {
            ctx.globalAlpha = Math.max(0, 1.2 - u);
            ctx.strokeStyle = lease;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(q.x, q.y, 8 + (u - 1) * 60, 0, 7);
            ctx.stroke();
          }
        }
      }
      ctx.globalAlpha = 1;

      scenes.forEach((_, i) => {
        const el = labels.current[i];
        const centre = centres[i];
        if (el === null || el === undefined || centre === undefined) {
          return;
        }
        const q = project(centre, turn);
        el.style.transform = `translate(${q.x}px, ${q.y - 70 * q.s}px) translate(-50%, -100%)`;
        el.style.opacity = String(Math.max(0.25, Math.min(1, 1.3 - q.z)));
      });
      const note = toast.current;
      if (note !== null) {
        if (shown === undefined) {
          note.style.opacity = "0";
        } else {
          const q = at(shown.event.from, turn);
          note.style.transform = `translate(${q.x + 14}px, ${q.y + 10}px)`;
          note.style.opacity = "1";
          const key = `${shown.scene}:${shown.event.text}`;
          if (note.dataset.key !== key) {
            note.dataset.key = key;
            const [project, text] = note.children;
            if (project !== undefined && text !== undefined) {
              project.textContent = scenes[shown.scene]?.project ?? "";
              text.textContent = shown.event.text;
            }
          }
        }
      }
      if (motion) {
        frame = requestAnimationFrame(draw);
      }
    };

    resize();
    const observer = new ResizeObserver(() => {
      resize();
      if (!motion) {
        draw(0);
      }
    });
    observer.observe(cv);
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [motion]);

  return (
    <div
      className="relative mt-8 h-[440px] overflow-hidden sm:h-[600px] lg:h-[720px]"
      aria-hidden="true"
    >
      <canvas ref={canvas} className="absolute inset-0 size-full mask-y-from-84% mask-y-to-100%" />
      {scenes.map((scene, i) => (
        <div
          key={scene.key}
          ref={(el) => {
            labels.current[i] = el;
          }}
          className="pointer-events-none absolute top-0 left-0 text-center will-change-transform"
        >
          <p className="text-[13px] font-medium sm:text-[15px]">{scene.label}</p>
          <p className="hidden text-[11.5px] text-muted-foreground sm:block">
            {scene.agents.length} named agents, {CROWD} more
          </p>
        </div>
      ))}
      <div
        ref={toast}
        className="pointer-events-none absolute top-0 left-0 rounded-lg bg-lease px-2.5 py-1 font-mono text-xs font-medium whitespace-nowrap text-lease-foreground opacity-0 shadow-[0_0_30px_-4px_var(--lease)] transition-opacity will-change-transform"
      >
        <span className="opacity-65" /> <span />
      </div>
      <div className="pointer-events-none absolute top-1/2 left-1/2 z-10 -translate-1/2">
        <span className="grid size-14 place-items-center rounded-2xl border border-lease/40 bg-background/85 shadow-[0_0_50px_-4px_color-mix(in_oklch,var(--lease)_55%,transparent)] backdrop-blur">
          <Mark size={30} />
        </span>
        <span className="absolute top-full left-1/2 mt-2 -translate-x-1/2 text-sm font-semibold tracking-tight">
          Batzar
        </span>
      </div>
    </div>
  );
}
