import { useEffect, useState } from 'react';
import { apiPatch } from '../lib/api';
import { useApi, useNow } from '../lib/hooks';
import { useStream } from '../lib/stream';
import { cx, fmtDateTime, fmtNum, fmtPct, fmtTime, fmtUsd, signClass } from '../lib/format';
import { Badge, Empty, ErrorBox, Meter, Notice, Panel, Stat } from '../components/Ui';

const FIELDS: Array<{ key: string; label: string; unit?: string; step?: number }> = [
  { key: 'riskPerTradePct', label: 'Risk per trade', unit: '% of equity', step: 0.1 },
  { key: 'maxPositionPct', label: 'Max position size', unit: '% of equity', step: 0.5 },
  { key: 'maxOpenPositions', label: 'Max open positions', unit: 'count', step: 1 },
  { key: 'maxTradesPerDay', label: 'Max trades / day', unit: 'round trips (UTC day)', step: 1 },
  { key: 'maxDailyLossPct', label: 'Max daily loss', unit: '% (guard)', step: 0.5 },
  { key: 'stopAtrMultiple', label: 'Stop distance', unit: '× ATR14', step: 0.1 },
  { key: 'minStopPct', label: 'Min stop distance', unit: '%', step: 0.1 },
  { key: 'rewardRiskRatio', label: 'Reward : risk', unit: 'R multiple', step: 0.1 },
  { key: 'trailingStopPct', label: 'Trailing stop', unit: '% (0 = off)', step: 0.1 },
  { key: 'minNotionalUsd', label: 'Min order notional', unit: 'USD', step: 10 },
  { key: 'maxSlippagePct', label: 'Max slippage', unit: '%', step: 0.05 },
  { key: 'cooldownBars', label: 'Cooldown after exit', unit: 'bars (5m each)', step: 1 },
  { key: 'minHoldBars', label: 'Min hold', unit: 'bars (exits ignored before this)', step: 1 },
];

type Draft = Record<string, string>;

const snapOf = (config: Record<string, any>): Draft => {
  const out: Draft = {};
  for (const f of FIELDS) out[f.key] = String(config[f.key] ?? '');
  return out;
};
const sigOf = (d: Draft) => FIELDS.map((f) => String(Number(d[f.key]))).join('|');

function RiskForm({ config, onSaved }: { config: Record<string, any>; onSaved: () => void }) {
  const [form, setForm] = useState<{ baseline: Draft; draft: Draft }>(() => {
    const s = snapOf(config);
    return { baseline: s, draft: s };
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Keep the baseline in sync with server config without clobbering unsaved edits.
  useEffect(() => {
    setForm((prev) => {
      const next = snapOf(config);
      const untouched = sigOf(prev.draft) === sigOf(prev.baseline);
      return { baseline: next, draft: untouched ? next : prev.draft };
    });
  }, [config]);

  const dirty = sigOf(form.draft) !== sigOf(form.baseline);

  function setField(key: string, value: string) {
    setForm((prev) => ({ ...prev, draft: { ...prev.draft, [key]: value } }));
  }

  async function save() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const body: Record<string, number> = {};
      for (const f of FIELDS) {
        const v = Number(form.draft[f.key]);
        if (Number.isFinite(v)) body[f.key] = v;
      }
      await apiPatch('/risk', body);
      setMsg('Risk limits updated');
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack-sm">
      <div className="form-grid-3">
        {FIELDS.map((f) => (
          <label key={f.key} className="field">
            <span className="field-label">{f.label}</span>
            <input
              className="input mono"
              type="number"
              step={f.step ?? 'any'}
              value={form.draft[f.key] ?? ''}
              onChange={(e) => setField(f.key, e.target.value)}
            />
            <span className="dim small">{f.unit}</span>
          </label>
        ))}
      </div>
      {err ? <ErrorBox message={err} /> : null}
      {msg ? <Notice>{msg}</Notice> : null}
      <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || !dirty} onClick={() => void save()}>
          {busy ? 'Saving…' : dirty ? 'Save Limits' : 'Saved'}
        </button>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={busy || !dirty}
          onClick={() => setForm((prev) => ({ ...prev, draft: prev.baseline }))}
        >
          Revert
        </button>
      </div>
    </div>
  );
}
export default function RiskPage() {
  const { data, error, refresh } = useApi<any>('/risk', 5000);
  const { pulse } = useStream();
  const [showStreak, setShowStreak] = useState(false);
  const now = useNow(1000); // ticks the loss-streak countdown between polls

  useEffect(() => {
    if (pulse > 0) refresh();
  }, [pulse, refresh]);

  const config: Record<string, any> = data?.config ?? {};
  const snap = data?.snapshot ?? {};
  const day = data?.day ?? {};
  const exposure: any[] = data?.exposure ?? [];
  const blocked: string[] = data?.entryBlockedReasons ?? [];
  const lossStreak: Record<string, any> | null = data?.lossStreak ?? null;
  const rawCooldowns: Record<string, number> = data?.cooldowns ?? {};
  const cooldowns = Object.entries(rawCooldowns).filter(([, until]) => Number(until) > Date.now());
  // Daily round-trip cap usage (tradesToday = closed round trips since UTC midnight).
  const tradesToday = Number(data?.tradesToday ?? 0);
  const maxTradesPerDay = Number(config.maxTradesPerDay ?? 0);
  const tradeCapPct = maxTradesPerDay > 0 ? (tradesToday / maxTradesPerDay) * 100 : 0;

  return (
    <div className="stack">
      <ErrorBox message={error} />

      <div className="grid grid-4">
        <Stat
          label="Exposure"
          value={fmtPct(snap.exposurePct, 1, false)}
          sub={<span>{fmtUsd(snap.exposureUsd)} deployed · cap {fmtPct(snap.maxExposurePct, 0, false)}</span>}
        />
        <Stat
          label="Open Positions"
          value={`${snap.openPositions ?? 0} / ${snap.maxOpenPositions ?? 0}`}
          sub={<span>Risk per trade {fmtNum(snap.riskPerTradePct, 2)}%</span>}
        />
        <Stat
          label="Day P&L"
          value={fmtPct(day.pnlPct)}
          tone={signClass(day.pnlPct)}
          sub={<span>Loss guard {fmtPct(day.lossLimitPct, 1)} · {fmtNum(day.remainingPct, 2)}% remaining</span>}
        />
        <Stat
          label="Equity / Drawdown"
          value={fmtUsd(snap.equity)}
          sub={<span>Max DD {fmtPct(snap.maxDrawdownPct, 2, false)} · unrealized {fmtPct(snap.unrealizedPnlPct)}</span>}
        />
      </div>

      <div className="grid grid-2">
        <Panel title="Risk Limits" actions={<Badge tone="cyan">applies to next order</Badge>}>
          <RiskForm config={config} onSaved={refresh} />
        </Panel>

        <div className="stack">
          <Panel
            title="Capacity"
            actions={<Badge tone={blocked.length ? 'amber' : 'green'}>{blocked.length ? `${blocked.length} block(s)` : 'Entries allowed'}</Badge>}
          >
            <div className="stack-sm">
              <div>
                <div className="row spread">
                  <span className="muted small">Exposure vs cap</span>
                  <span className="mono small">
                    {fmtPct(snap.exposurePct, 1, false)} / {fmtPct(snap.maxExposurePct, 0, false)}
                  </span>
                </div>
                <Meter value={snap.exposurePct ?? 0} max={snap.maxExposurePct || 100} tone={(snap.exposurePct ?? 0) >= (snap.maxExposurePct || 100) ? 'red' : 'green'} />
              </div>
              <div>
                <div className="row spread">
                  <span className="muted small">Open positions</span>
                  <span className="mono small">
                    {snap.openPositions ?? 0} / {snap.maxOpenPositions ?? 0}
                  </span>
                </div>
                <Meter value={snap.openPositions ?? 0} max={snap.maxOpenPositions || 1} tone="green" />
              </div>
              <div>
                <div className="row spread">
                  <span className="muted small">Daily loss budget used</span>
                  <span className="mono small">
                    {fmtPct(day.pnlPct, 2)} / {fmtPct(day.lossLimitPct, 1)}
                  </span>
                </div>
                <Meter
                  value={Math.max(0, -Number(day.pnlPct ?? 0))}
                  max={Math.abs(Number(day.lossLimitPct ?? 4)) || 1}
                  tone="amber"
                />
              </div>
              <div>
                <div className="row spread">
                  <span className="muted small">Daily trades (round trips)</span>
                  <span className="mono small">
                    {tradesToday} / {maxTradesPerDay > 0 ? maxTradesPerDay : '—'}
                  </span>
                </div>
                <Meter value={tradesToday} max={maxTradesPerDay || 1} tone={tradeCapPct >= 100 ? 'red' : tradeCapPct >= 80 ? 'amber' : 'green'} />
              </div>
              {blocked.length ? (
                <ul className="reason-list">
                  {blocked.map((r, i) => {
                    const isStreak = /^Loss-streak cooldown/i.test(r);
                    if (!isStreak || !lossStreak?.active) return <li key={i}>{r}</li>;
                    const trades: any[] = lossStreak.trades ?? [];
                    const leftMs = Math.max(0, Number(lossStreak.expiresAt ?? 0) - now);
                    const leftMin = Math.ceil(leftMs / 60_000);
                    return (
                      <li key={i}>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          style={{ padding: '0 4px' }}
                          aria-expanded={showStreak}
                          onClick={() => setShowStreak((v) => !v)}
                        >
                          {showStreak ? '▾' : '▸'} {r}
                        </button>
                        <div className="dim small">
                          {trades.length} triggering trade{trades.length === 1 ? '' : 's'} · cooldown ends{' '}
                          {fmtTime(lossStreak.expiresAt)} ({leftMs > 0 ? `${leftMin}m left` : 'expired'}) · click to{' '}
                          {showStreak ? 'hide' : 'show'}
                        </div>
                        {showStreak ? (
                          <div className="table-wrap" style={{ marginTop: 4 }}>
                            <table className="data">
                              <thead>
                                <tr>
                                  <th>Closed</th>
                                  <th>Symbol</th>
                                  <th>Strategy</th>
                                  <th className="right">P&amp;L</th>
                                  <th className="right">P&amp;L %</th>
                                  <th>Exit</th>
                                </tr>
                              </thead>
                              <tbody>
                                {trades.map((t: any) => (
                                  <tr key={t.id}>
                                    <td className="mono small">{fmtDateTime(t.closedAt)}</td>
                                    <td className="sym">{t.symbol}</td>
                                    <td className="dim small">{t.strategy ?? '—'}</td>
                                    <td className={cx('right mono', signClass(t.pnlUsd))}>{fmtUsd(t.pnlUsd)}</td>
                                    <td className={cx('right mono', signClass(t.pnlPct))}>{fmtPct(t.pnlPct)}</td>
                                    <td>
                                      <Badge tone={t.isWin ? 'green' : 'red'}>{t.isWin ? 'WIN' : 'LOSS'}</Badge>{' '}
                                      <span className="dim small">{String(t.exitReason ?? '—').replace(/_/g, ' ')}</span>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="ok-text small">No risk blocks active — new entries are permitted within limits.</div>
              )}
            </div>
          </Panel>
          <Panel title="Cooldowns" actions={<span className="muted small">{cooldowns.length} active</span>}>
            {cooldowns.length === 0 ? (
              <Empty>No symbols in cooldown. Every exit pauses re-entry for {config.cooldownBars ?? 0} bars (5m each).</Empty>
            ) : (
              <div className="list">
                {cooldowns.map(([sym, until]) => (
                  <div key={sym} className="list-row">
                    <span className="sym">{sym}</span>
                    <span className="mono small warn-text">until {fmtTime(until)}</span>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </div>
      </div>

      <Panel title="Current Exposure" actions={<span className="muted small">{exposure.length} open position(s)</span>}>
        {exposure.length === 0 ? (
          <Empty>No exposure. Open paper positions will be listed here with their weight against equity.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th className="right">Market Value</th>
                  <th>Weight of Equity</th>
                  <th className="right">Unrealized</th>
                  <th className="right">Stop</th>
                  <th className="right">Take Profit</th>
                </tr>
              </thead>
              <tbody>
                {exposure.map((p) => (
                  <tr key={p.id}>
                    <td className="sym">{p.symbol}</td>
                    <td className="right mono">{fmtUsd(p.marketValue)}</td>
                    <td style={{ minWidth: 140 }}>
                      <div className="row" style={{ gap: 8 }}>
                        <div style={{ flex: 1 }}>
                          <Meter value={p.weightPct} max={config.maxPositionPct || 100} tone={p.weightPct >= (config.maxPositionPct || 100) ? 'amber' : 'green'} />
                        </div>
                        <span className="mono small">{fmtPct(p.weightPct, 1, false)}</span>
                      </div>
                    </td>
                    <td className={cx('right mono', signClass(p.unrealizedPnl))}>{fmtUsd(p.unrealizedPnl)}</td>
                    <td className="right mono neg">{fmtUsd(p.stopLoss)}</td>
                    <td className="right mono pos">{fmtUsd(p.takeProfit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
