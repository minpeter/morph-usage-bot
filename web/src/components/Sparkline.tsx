export function Sparkline({
  points,
  pct,
  width = 76,
  height = 20,
  fluid = false,
  className = "",
}: {
  points: [number, number][];
  pct: number;
  width?: number;
  height?: number;
  fluid?: boolean;
  className?: string;
}) {
  if (!points || points.length < 2) return null;
  const pad = 2;
  const minT = points[0][0];
  const maxT = points[points.length - 1][0];
  const spanT = Math.max(1, maxT - minT);

  let minV = Infinity;
  let maxV = -Infinity;
  for (const [, v] of points) {
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  // Auto-scale Y domain with a minimum 16% span so real quota movement is legible
  const rawSpan = maxV - minV;
  const targetSpan = Math.max(16, rawSpan * 1.15);
  const mid = (minV + maxV) / 2;
  let domainMin = Math.max(0, mid - targetSpan / 2);
  let domainMax = Math.min(100, domainMin + targetSpan);
  domainMin = Math.max(0, domainMax - targetSpan);
  const domainSpan = Math.max(1, domainMax - domainMin);

  const coords = points.map(([t, v]) => {
    const x = pad + ((t - minT) / spanT) * (width - pad * 2);
    const clamped = Math.max(domainMin, Math.min(domainMax, v));
    const y = height - pad - ((clamped - domainMin) / domainSpan) * (height - pad * 2);
    return [x.toFixed(1), y.toFixed(1)] as const;
  });

  const line = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c[0]},${c[1]}`).join(" ");
  const area = `${line} L${coords[coords.length - 1][0]},${height - pad} L${coords[0][0]},${height - pad} Z`;
  // Empty is a resting state, so the history line goes neutral instead of alarm red.
  const stroke = pct >= 20 ? "var(--signal)" : pct > 0 ? "#f59e0b" : "var(--muted-foreground)";

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={className}
      style={fluid ? { width: "100%", height } : { width, height }}
      aria-hidden="true"
    >
      <path d={area} fill={stroke} fillOpacity={0.16} />
      <path d={line} fill="none" stroke={stroke} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
