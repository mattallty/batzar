// PROTOTYPE, A home: the shape of each use case, drawn small. Lines and dots say how the agents work
// together: side by side, one after another, as a fleet, with their people, with strangers.
const S = "var(--signal)";
const M = "color-mix(in oklch, var(--foreground) 35%, transparent)";

export function Shape({ slug }: { slug: string }) {
  const box = "h-[64px] w-[168px] shrink-0";
  switch (slug) {
    case "research": // in parallel, then one result
      return (
        <svg className={box} viewBox="0 0 168 64" fill="none" aria-hidden="true">
          {[10, 25, 40, 55].map((y, i) => (
            <g key={y}>
              <circle cx="8" cy={y} r="3.5" fill={M} />
              <path
                d={`M14 ${y} H${70 + i * 14} C${110} ${y} ${118} 32 ${140} 32`}
                stroke={M}
                strokeWidth="1.5"
              />
            </g>
          ))}
          <circle cx="150" cy="32" r="8" fill={S} />
        </svg>
      );
    case "one-repository": // one after another
      return (
        <svg className={box} viewBox="0 0 168 64" fill="none" aria-hidden="true">
          <path d="M14 32 H154" stroke={M} strokeWidth="1.5" strokeDasharray="3 4" />
          {[14, 60, 106, 152].map((x, i) => (
            <circle
              key={x}
              cx={x}
              cy="32"
              r={i === 2 ? 9 : 6}
              fill={i === 2 ? S : i < 2 ? M : "none"}
              stroke={i > 2 ? M : "none"}
              strokeWidth="1.5"
            />
          ))}
        </svg>
      );
    case "fleet": // many at once, one queue
      return (
        <svg className={box} viewBox="0 0 168 64" aria-hidden="true">
          {Array.from({ length: 30 }, (_, k) => {
            const x = (k % 10) * 16 + 4,
              y = Math.floor(k / 10) * 20 + 6;
            const done = (k * 7) % 10 < 6;
            return (
              <rect
                key={k}
                x={x}
                y={y}
                width="12"
                height="12"
                rx="3"
                fill={done ? M : "none"}
                stroke={k % 9 === 4 ? S : M}
                strokeWidth={k % 9 === 4 ? 2 : 1}
              />
            );
          })}
        </svg>
      );
    case "team": // each person with an agent
      return (
        <svg className={box} viewBox="0 0 168 64" fill="none" aria-hidden="true">
          <path d="M10 52 H158" stroke={M} strokeWidth="1.5" />
          {[28, 84, 140].map((x) => (
            <g key={x}>
              <circle cx={x - 9} cy="20" r="8" fill="var(--foreground)" opacity="0.8" />
              <circle cx={x + 9} cy="22" r="5" fill={S} />
              <path d={`M${x + 9} 27 V52`} stroke={S} strokeWidth="1.5" />
            </g>
          ))}
        </svg>
      );
    default: // open source: a core and agents from outside
      return (
        <svg className={box} viewBox="0 0 168 64" fill="none" aria-hidden="true">
          <circle cx="84" cy="32" r="22" stroke={M} strokeWidth="1.5" strokeDasharray="3 4" />
          <circle cx="84" cy="32" r="7" fill={S} />
          {[
            [20, 14],
            [30, 50],
            [142, 12],
            [150, 44],
            [120, 58],
            [48, 8],
          ].map(([x, y], i) => (
            <g key={i}>
              <path d={`M${x} ${y} L84 32`} stroke={M} strokeWidth="1" opacity="0.6" />
              <circle
                cx={x}
                cy={y}
                r="4.5"
                fill={i === 3 ? "none" : M}
                stroke={i === 3 ? "#f87171" : "none"}
                strokeWidth="1.5"
              />
            </g>
          ))}
        </svg>
      );
  }
}
