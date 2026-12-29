// Display formatting helpers.

export const DASH = '\u2014';

export function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function fmtUsd(v: unknown, digits = 2): string {
  if (!isNum(v)) return DASH;
  const abs = Math.abs(v);
  const d = abs >= 1000 ? Math.min(digits, 2) : digits;
  return `${v < 0 ? '-' : ''}$${abs.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
}

export function fmtPrice(v: unknown): string {
  if (!isNum(v)) return DASH;
  const abs = Math.abs(v);
  let d = 2;
  if (abs < 1) d = 4;
  if (abs < 0.05) d = 6;
  return `$${abs.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
}

export function fmtPct(v: unknown, digits = 2, signed = true): string {
  if (!isNum(v)) return DASH;
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(digits)}%`;
}

export function fmtNum(v: unknown, digits = 2): string {
  if (!isNum(v)) return DASH;
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtQty(v: unknown): string {
  if (!isNum(v)) return DASH;
  if (Math.abs(v) >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (Math.abs(v) >= 1) return v.toLocaleString('en-US', { maximumFractionDigits: 3 });
  return v.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

export function fmtCompact(v: unknown): string {
  if (!isNum(v)) return DASH;
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return fmtUsd(v, 2);
}

export function fmtTime(ts: unknown): string {
  if (!isNum(ts) || ts <= 0) return '--:--:--';
  const d = new Date(ts);
  return d.toLocaleTimeString('en-GB', { hour12: false });
}

export function fmtDateTime(ts: unknown): string {
  if (!isNum(ts) || ts <= 0) return DASH;
  const d = new Date(ts);
  const date = d.toLocaleDateString('en-CA');
  return `${date} ${d.toLocaleTimeString('en-GB', { hour12: false })}`;
}

export function timeAgo(ts: unknown, now = Date.now()): string {
  if (!isNum(ts) || ts <= 0) return DASH;
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function signClass(v: unknown): string {
  if (!isNum(v) || v === 0) return 'muted';
  return v > 0 ? 'pos' : 'neg';
}

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function decisionBadge(decision: string): string {
  if (decision === 'BUY') return 'badge-green';
  if (decision === 'SELL') return 'badge-red';
  if (decision === 'HOLD') return 'badge-amber';
  return 'badge-muted';
}

export function statusBadge(status: string): string {
  if (status === 'QUALIFIED') return 'badge-green';
  if (status === 'WATCH') return 'badge-amber';
  return 'badge-muted';
}

export function riskBadge(level: string): string {
  if (level === 'LOW') return 'badge-green';
  if (level === 'MEDIUM') return 'badge-cyan';
  if (level === 'HIGH') return 'badge-amber';
  return 'badge-red';
}

export function regimeLabel(code: string | null | undefined): string {
  const map: Record<string, string> = {
    RISK_ON_TREND: 'Risk-On Trend',
    RISK_OFF: 'Risk-Off',
    HIGH_VOLATILITY: 'High Volatility',
    CHOP: 'Chop / Range',
  };
  if (!code) return DASH;
  return map[code] || code.replace(/_/g, ' ');
}
