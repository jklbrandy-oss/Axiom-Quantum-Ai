import { useState } from 'react';
import { apiPatch } from '../lib/api';
import { useApi } from '../lib/hooks';
import { fmtNum, timeAgo } from '../lib/format';
import { Badge, ErrorBox, Notice, Panel, Stat } from '../components/Ui';

function paramLabel(key: string): string {
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, (c) => c.toUpperCase())
    .replace(/Pct\b/, '%')
    .replace(/Usd\b/, '(USD)')
    .replace(/Rsi\b/, 'RSI')
    .trim();
}

function StrategyCard({ strategy, onSaved }: { strategy: any; onSaved: () => void }) {
  const defaults = strategy.defaultParams ?? strategy.params ?? {};
  const [enabled, setEnabled] = useState<boolean>(Boolean(strategy.enabled));
  const [weight, setWeight] = useState<number>(Number(strategy.weight ?? 1));
  const [params, setParams] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const k of Object.keys(strategy.params ?? {})) out[k] = String(strategy.params[k]);
    return out;
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const dirty =
    enabled !== Boolean(strategy.enabled) ||
    Math.abs(weight - Number(strategy.weight ?? 1)) > 1e-9 ||
    Object.keys(params).some((k) => Number(params[k]) !== Number(strategy.params?.[k]));

  async function save(nextParams?: Record<string, string>, nextWeight?: number) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const payloadParams: Record<string, number> = {};
      const src = nextParams ?? params;
      for (const k of Object.keys(defaults)) {
        const v = Number(src[k]);
        if (Number.isFinite(v)) payloadParams[k] = v;
      }
      await apiPatch(`/strategies/${strategy.id}`, {
        enabled,
        weight: nextWeight ?? weight,
        params: payloadParams,
      });
      setMsg('Saved');
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  }

  function resetDefaults() {
    const out: Record<string, string> = {};
    for (const k of Object.keys(defaults)) out[k] = String(defaults[k]);
    const defaultWeight = Number(strategy.weight ?? 1);
    setParams(out);
    setWeight(defaultWeight);
    void save(out, defaultWeight);
  }

  return (
    <Panel
      title={
        <span className="row" style={{ gap: 8 }}>
          {strategy.name}
          <Badge tone={enabled ? 'green' : 'muted'} dot={enabled}>{enabled ? 'Enabled' : 'Disabled'}</Badge>
        </span>
      }
      actions={<span className="muted small">updated {timeAgo(strategy.updatedAt)}</span>}
    >
      <div className="stack-sm">
        <p className="text muted">{strategy.description}</p>

        <label className="row spread" style={{ cursor: 'pointer' }}>
          <span className="muted small">Enabled in signal stack</span>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        </label>

        <div>
          <div className="row spread">
            <span className="muted small">Weight</span>
            <span className="mono small">×{fmtNum(weight, 2)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={3}
            step={0.05}
            value={weight}
            style={{ width: '100%' }}
            onChange={(e) => setWeight(Number(e.target.value))}
          />
        </div>

        <div className="form-grid">
          {Object.keys(defaults).map((key) => (
            <label key={key} className="field">
              <span className="field-label">{paramLabel(key)}</span>
              <input
                className="input mono"
                type="number"
                step="any"
                value={params[key] ?? ''}
                onChange={(e) => setParams((p) => ({ ...p, [key]: e.target.value }))}
              />
            </label>
          ))}
        </div>

        {err ? <ErrorBox message={err} /> : null}
        {msg ? <Notice>{msg}</Notice> : null}

        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !dirty} onClick={() => void save()}>
            {busy ? 'Saving…' : dirty ? 'Save Changes' : 'Saved'}
          </button>
          <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={resetDefaults}>
            Reset to Defaults
          </button>
        </div>
      </div>
    </Panel>
  );
}

export default function StrategiesPage() {
  const { data, error, refresh } = useApi<any>('/strategies', 0);
  const strategies: any[] = data?.strategies ?? [];
  const enabledCount = strategies.filter((s) => s.enabled).length;
  const totalWeight = strategies.filter((s) => s.enabled).reduce((sum, s) => sum + Number(s.weight || 0), 0);

  return (
    <div className="stack">
      <ErrorBox message={error} />

      <div className="grid grid-3">
        <Stat label="Strategy Stack" value={`${enabledCount} / ${strategies.length}`} sub="Enabled strategies voting on every tick" />
        <Stat label="Active Weight" value={`×${fmtNum(totalWeight, 2)}`} sub="Total weight across enabled strategies" />
        <Stat label="Blending" value="Weighted Vote" sub="Score = Σ(direction × confidence × weight) / Σ weight" />
      </div>

      {strategies.length === 0 ? (
        <div className="empty">No strategies registered.</div>
      ) : (
        <div className="grid grid-2">
          {strategies.map((s) => (
            <StrategyCard key={s.id} strategy={s} onSaved={refresh} />
          ))}
        </div>
      )}
    </div>
  );
}