// Lightweight dependency-free SVG charts.

export function EquityChart({
  points,
  height = 150,
}: {
  points: Array<{ ts: number; equity: number }>;
  height?: number;
}) {
  if (!points || points.length < 2) {
    return <div className="empty">Equity curve will appear after a few engine ticks.</div>;
  }
  const w = 640;
  const h = height;
  const pad = 8;
  const values = points.map((p) => p.equity);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const innerW = w - pad * 2;
  const innerH = h - pad * 2;
  const stepX = innerW / (points.length - 1);
  const coords: Array<[number, number]> = points.map((p, i) => [
    pad + i * stepX,
    pad + (1 - (p.equity - min) / range) * innerH,
  ]);
  const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = coords[coords.length - 1];
  const area = `${line} L${last[0].toFixed(1)},${(h - pad).toFixed(1)} L${pad},${(h - pad).toFixed(1)} Z`;
  const up = values[values.length - 1] >= values[0];
  const stroke = up ? '#22c55e' : '#ef4444';
  const gid = up ? 'eqGradUp' : 'eqGradDown';
  return (
    <svg className="chart-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ height }}>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.3" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <line x1={pad} x2={w - pad} y1={h - pad} y2={h - pad} stroke="#1b2a42" strokeWidth="1" />
      <path d={area} fill={`url(#${gid})`} />
      <path d={line} fill="none" stroke={stroke} strokeWidth="1.8" vectorEffect="non-scaling-stroke" />
      <circle cx={last[0]} cy={last[1]} r="3" fill={stroke} />
    </svg>
  );
}

export function Sparkline({
  values,
  width = 100,
  height = 28,
}: {
  values: number[];
  width?: number;
  height?: number;
}) {
  if (!values || values.length < 2) return <span className="dim small">–</span>;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const pad = 2;
  const stepX = (width - pad * 2) / (values.length - 1);
  const d = values
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${(pad + i * stepX).toFixed(1)},${(pad + (1 - (v - min) / range) * (height - pad * 2)).toFixed(1)}`)
    .join(' ');
  const up = values[values.length - 1] >= values[0];
  const stroke = up ? '#22c55e' : '#ef4444';
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ display: 'block' }}>
      <path d={d} fill="none" stroke={stroke} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

// Horizontal diverging bar for whale net flow / scores around a zero center.
export function DivergingBar({ value, max = 100 }: { value: number; max?: number }) {
  const pct = Math.min(100, (Math.abs(value) / (max || 1)) * 100) / 2;
  const pos = value >= 0;
  return (
    <div style={{ position: 'relative', height: 6, background: '#0f1c30', borderRadius: 999, minWidth: 80 }}>
      <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 1, background: '#24364f' }} />
      <div
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: pos ? '50%' : `${50 - pct}%`,
          width: `${pct}%`,
          background: pos ? '#22c55e' : '#ef4444',
          borderRadius: 999,
        }}
      />
    </div>
  );
}
