const start = 146;
const sweep = 248;

function point(radius: number, degrees: number) {
  const angle = degrees * Math.PI / 180;
  return [160 + radius * Math.cos(angle), 160 + radius * Math.sin(angle)];
}

function arc(radius: number, fraction: number) {
  const end = start + sweep * fraction;
  return `M ${point(radius, start)} A ${radius} ${radius} 0 ${sweep * fraction > 180 ? 1 : 0} 1 ${point(radius, end)}`;
}

export function AllowanceDial({ percent }: { percent: number | null }) {
  const value = Math.max(0, Math.min(100, percent ?? 0));
  const angle = start + sweep * value / 100;
  const ink = value >= 20 ? "#4ee69a" : value > 0 ? "#f0b356" : "#ef6b5b";
  return (
    <svg className="dial" viewBox="0 0 320 320" role="img"
      aria-label={percent === null ? "Daily allowance unavailable" : `Daily allowance ${Math.round(value)}% remaining`}>
      <defs>
        <linearGradient id="dial-bezel" x2=".75" y2="1" gradientUnits="objectBoundingBox">
          <stop stopColor="#a1a69d" /><stop offset=".32" stopColor="#50564e" />
          <stop offset=".6" stopColor="#1b1f1b" /><stop offset="1" stopColor="#686d64" />
        </linearGradient>
        <radialGradient id="dial-face" cx=".42" cy=".34" r=".74">
          <stop stopColor="#303431" /><stop offset=".67" stopColor="#202320" />
          <stop offset="1" stopColor="#101211" />
        </radialGradient>
      </defs>
      <circle cx="160" cy="160" r="157" fill="url(#dial-bezel)" stroke="#72776f" strokeWidth="2" />
      <circle cx="160" cy="160" r="149" fill="url(#dial-face)" stroke="#090b09" strokeWidth="4" />
      {Array.from({ length: 81 }, (_, i) => {
        const degrees = start + sweep * i / 80;
        const major = i % 8 === 0;
        return <path key={i} d={`M ${point(major ? 122 : 128, degrees)} L ${point(139, degrees)}`}
          stroke={percent !== null && i <= value * 0.8 ? ink : "#91978e"} strokeWidth={major ? 2.5 : 1.25} />;
      })}
      <path d={arc(115, 1)} fill="none" stroke="#53594f" strokeWidth="3" />
      {value > 0 && <path d={arc(115, value / 100)} fill="none" stroke={ink} strokeWidth="3" />}
      <path d={arc(109, .2)} fill="none" stroke="#f0b356" strokeWidth="2.8" />
      <path d={arc(109, .08)} fill="none" stroke="#ef6b5b" strokeWidth="2.8" />
      {[0, 25, 50, 75, 100].map(n => {
        const [x, y] = point(96, start + sweep * n / 100);
        return <text className="dial-label" key={n} x={x} y={y + 5} textAnchor="middle" fill="#d6dbd1" fontSize="15">{n}</text>;
      })}
      {percent !== null && <path d={`M ${point(18, angle + 151)} L ${point(110, angle)} L ${point(18, angle - 151)} Z`} fill={ink} />}
      <circle cx="160" cy="160" r="14" fill="#333931" stroke="#a6ada1" strokeWidth="2" />
      <circle cx="160" cy="160" r="5" fill={percent === null ? "#91978e" : ink} />
      <text x="160" y="235" textAnchor="middle" fontSize="33" fill="#f3f5ef">{percent === null ? "—" : `${Math.round(value)}%`}</text>
      <text className="dial-label" x="160" y="258" textAnchor="middle" fontSize="14" fill="#b5bcb0" letterSpacing="1.4">REMAINING</text>
    </svg>
  );
}

export function Fasteners() {
  return <div className="fasteners" aria-hidden="true"><i /><i /><i /><i /></div>;
}
