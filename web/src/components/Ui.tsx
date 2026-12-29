import type { ReactNode } from 'react';
import { cx } from '../lib/format';

export function Panel({
  title,
  actions,
  children,
  className,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cx('panel', className)}>
      {title || actions ? (
        <div className="panel-head">
          <div className="panel-title">{title}</div>
          {actions ? <div className="row wrap">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function Stat({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: string;
}) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className={cx('stat-value', tone)}>{value}</div>
      {sub !== undefined ? <div className="stat-sub">{sub}</div> : null}
    </div>
  );
}

export function Badge({ tone = 'muted', children, dot }: { tone?: string; children: ReactNode; dot?: boolean }) {
  return (
    <span className={cx('badge', `badge-${tone}`)}>
      {dot ? <span className="dot" /> : null}
      {children}
    </span>
  );
}

export function ErrorBox({ message }: { message?: string | null }) {
  if (!message) return null;
  return <div className="error-box">{message}</div>;
}

export function Notice({ children }: { children: ReactNode }) {
  return <div className="notice-box">{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Meter({ value, max = 100, tone }: { value: number; max?: number; tone?: 'green' | 'red' | 'amber' }) {
  const pct = Math.max(0, Math.min(100, max > 0 ? (value / max) * 100 : 0));
  const bg =
    tone === 'green'
      ? 'linear-gradient(90deg, #16a34a, #4ade80)'
      : tone === 'red'
        ? 'linear-gradient(90deg, #dc2626, #f87171)'
        : tone === 'amber'
          ? 'linear-gradient(90deg, #d97706, #fbbf24)'
          : undefined;
  return (
    <div className="meter">
      <span style={{ width: `${pct}%`, background: bg }} />
    </div>
  );
}

export function ScoreBar({ score }: { score: number }) {
  const tone = score >= 65 ? 'green' : score >= 45 ? undefined : 'amber';
  return (
    <div className="score-bar">
      <div style={{ flex: 1 }}>
        <Meter value={score} max={100} tone={tone} />
      </div>
      <span className="mono small">{Math.round(score)}</span>
    </div>
  );
}

export function Tabs<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<{ id: T; label: string }>;
  onChange: (v: T) => void;
}) {
  return (
    <div className="tabs">
      {options.map((o) => (
        <button key={o.id} className={cx('chip-btn', value === o.id && 'active')} onClick={() => onChange(o.id)} type="button">
          {o.label}
        </button>
      ))}
    </div>
  );
}
