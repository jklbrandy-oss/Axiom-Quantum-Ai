import { useEffect, useMemo, useState } from 'react';
import { apiPost } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useStream } from '../lib/stream';
import { cx, decisionBadge, fmtNum, fmtPct, fmtPrice, signClass, timeAgo } from '../lib/format';
import { Badge, Empty, ErrorBox, Meter, Panel, ScoreBar, Stat, Tabs } from '../components/Ui';

type DecisionFilter = 'ALL' | 'BUY' | 'SELL' | 'HOLD' | 'NO_TRADE';

export default function SignalsPage() {
  const [decision, setDecision] = useState<DecisionFilter>('ALL');
  const [actedOnly, setActedOnly] = useState(false);
  const query = useMemo(() => {
    const p = new URLSearchParams({ limit: '120' });
    if (decision !== 'ALL') p.set('decision', decision);
    if (actedOnly) p.set('acted', 'true');
    return `/signals?${p.toString()}`;
  }, [decision, actedOnly]);
  const { data, error, refresh } = useApi<any>(query, 5000);
  const { pulse } = useStream();
  const [selectedId, setSelectedId] = useState<number | null>(null);

  const scanner = useApi<any>('/scanner', 15000);
  const symbols: string[] = useMemo(() => (scanner.data?.scans ?? []).map((s: any) => s.symbol), [scanner.data]);
  const [evalSymbol, setEvalSymbol] = useState('SOL');
  const [evaluating, setEvaluating] = useState(false);
  const [evalResult, setEvalResult] = useState<any>(null);
  const [evalError, setEvalError] = useState<string | null>(null);

  useEffect(() => {
    if (pulse > 0) refresh();
  }, [pulse, refresh]);

  const signals: any[] = data?.signals ?? [];
  const stats = data?.stats ?? { windowHours: 24, total: 0, counts: {}, acted: 0, avgConfidence: 0 };
  const counts = stats.counts ?? {};
  const active = useMemo(() => signals.find((s) => s.id === selectedId) ?? signals[0] ?? null, [signals, selectedId]);

  async function runEvaluate() {
    setEvaluating(true);
    setEvalError(null);
    try {
      const res = await apiPost<any>('/signals/evaluate', { symbol: evalSymbol });
      setEvalResult(res);
    } catch (e) {
      setEvalError(e instanceof Error ? e.message : 'Evaluation failed');
    } finally {
      setEvaluating(false);
    }
  }

  return (
    <div className="stack">
      <ErrorBox message={error} />

      <div className="grid grid-4">
        <Stat label={`Signals (${stats.windowHours}h)`} value={fmtNum(stats.total, 0)} sub={<span>{counts.BUY ?? 0} buy · {counts.SELL ?? 0} sell · {counts.HOLD ?? 0} hold · {counts.NO_TRADE ?? 0} no-trade</span>} />
        <Stat label="Actioned" value={fmtNum(stats.acted, 0)} sub="Passed confidence + risk gates" />
        <Stat label="Avg Confidence" value={`${fmtNum(stats.avgConfidence, 1)}%`} sub="Across all logged signals" />
        <Stat label="Signal Feed" value={<Badge tone="cyan">SSE live</Badge>} sub="Refreshes on every engine tick" />
      </div>

      <div className="grid grid-3">
        <Panel
          className="span-2"
          title="Signal Log"
          actions={
            <>
              <Tabs<DecisionFilter>
                value={decision}
                onChange={setDecision}
                options={[
                  { id: 'ALL', label: 'All' },
                  { id: 'BUY', label: 'Buy' },
                  { id: 'SELL', label: 'Sell' },
                  { id: 'HOLD', label: 'Hold' },
                  { id: 'NO_TRADE', label: 'No trade' },
                ]}
              />
              <button type="button" className={cx('chip-btn', actedOnly && 'active')} onClick={() => setActedOnly((v) => !v)}>
                Acted only
              </button>
            </>
          }
        >
          {signals.length === 0 ? (
            <Empty>No signals match this filter yet.</Empty>
          ) : (
            <div className="table-wrap" style={{ maxHeight: 460 }}>
              <table className="data">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Symbol</th>
                    <th>Decision</th>
                    <th className="right">Confidence</th>
                    <th>Score</th>
                    <th className="right">Price</th>
                    <th>Regime</th>
                    <th>Analyst</th>
                    <th>Acted</th>
                  </tr>
                </thead>
                <tbody>
                  {signals.map((s) => (
                    <tr key={s.id} onClick={() => setSelectedId(s.id)} style={{ cursor: 'pointer' }}>
                      <td className="mono small muted">{timeAgo(s.ts)}</td>
                      <td className="sym">{s.symbol}</td>
                      <td><span className={cx('badge', decisionBadge(s.decision))}>{s.decision}</span></td>
                      <td className="right mono">{Math.round(s.confidence)}%</td>
                      <td><Meter value={Math.abs(s.score) * 100} max={100} tone={s.score > 0 ? 'green' : 'red'} /></td>
                      <td className="right mono">{fmtPrice(s.price)}</td>
                      <td className="muted small">{s.regime?.replace(/_/g, ' ') ?? '—'}</td>
                      <td>{analystCell(s)}</td>
                      <td>{s.acted ? <Badge tone="green">YES</Badge> : <span className="dim small">no</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
        <div className="stack">
          <Panel title="Evaluate Symbol" actions={<span className="muted small">dry run · no order</span>}>
            <div className="row" style={{ gap: 8 }}>
              <select className="select grow" value={evalSymbol} onChange={(e) => setEvalSymbol(e.target.value)}>
                {(symbols.length ? symbols : ['SOL']).map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
              <button type="button" className="btn btn-primary" disabled={evaluating} onClick={runEvaluate}>
                {evaluating ? 'Evaluating…' : 'Evaluate'}
              </button>
            </div>
            {evalError ? <ErrorBox message={evalError} /> : null}
            {evalResult ? <EvalResult result={evalResult} /> : (
              <p className="text muted" style={{ marginTop: 10 }}>
                Runs the enabled strategy stack against the latest candles and shows the vote breakdown. Nothing is executed.
              </p>
            )}
          </Panel>

          {active ? <SignalDetail signal={active} /> : null}
        </div>
      </div>
    </div>
  );
}

function analystCell(s: any) {
  if (!s.aiProvider) return <span className="dim small">—</span>;
  if (s.aiProvider === 'deepseek') {
    const conf = s.aiConfidence === null || s.aiConfidence === undefined ? '…' : `${Math.round(s.aiConfidence)}%`;
    return <Badge tone="purple">DS {conf}</Badge>;
  }
  return <Badge tone={s.aiFallback ? 'amber' : 'muted'}>{s.aiFallback ? 'heuristic fallback' : 'heuristic'}</Badge>;
}

function EvalResult({ result }: { result: any }) {
  const sig = result.signal ?? {};
  const snap = result.snapshot ?? {};
  const flow = result.flow ?? {};
  return (
    <div className="stack-sm" style={{ marginTop: 10 }}>
      <div className="row spread">
        <span className="sym">{result.symbol} · {fmtPrice(result.price)}</span>
        <span className={cx('badge', decisionBadge(sig.decision))}>{sig.decision}</span>
      </div>
      <div className="row" style={{ gap: 10 }}>
        <Badge tone="muted">score {typeof sig.score === 'number' ? sig.score.toFixed(3) : '—'}</Badge>
        <Badge tone="cyan">confidence {Math.round(sig.confidence ?? 0)}%</Badge>
      </div>
      <dl className="kv">
        <dt>RSI 14</dt>
        <dd>{fmtNum(snap.rsi14, 1)}</dd>
        <dt>ATR %</dt>
        <dd>{snap.atrPct !== undefined && snap.atrPct !== null ? `${(snap.atrPct * 100).toFixed(2)}%` : '—'}</dd>
        <dt>Trend</dt>
        <dd>{snap.trend ?? '—'}</dd>
        <dt>Volume ratio</dt>
        <dd>{fmtNum(snap.volumeRatio, 2)}</dd>
        <dt>BB %B</dt>
        <dd>{fmtNum(snap.bbPercentB, 2)}</dd>
        <dt>Whale flow</dt>
        <dd className={signClass(flow.netUsd)}>{flow.bias ?? 'NEUTRAL'}</dd>
      </dl>
      <VoteList votes={sig.votes ?? []} />
    </div>
  );
}

function SignalDetail({ signal }: { signal: any }) {
  return (
    <Panel
      title={`Signal #${signal.id} · ${signal.symbol}`}
      actions={<span className="muted small">{timeAgo(signal.ts)}</span>}
    >
      <div className="stack-sm">
        <div className="row spread">
          <span className={cx('badge', decisionBadge(signal.decision))}>{signal.decision}</span>
          <span className="mono small">{fmtPrice(signal.price)}</span>
        </div>
        <ScoreBar score={Math.min(100, Math.abs(signal.score) * 100)} />
        <p className="text muted">
          Score {fmtNum(signal.score, 4)} · confidence {Math.round(signal.confidence)}% · direction {signal.direction > 0 ? 'long' : signal.direction < 0 ? 'short' : 'flat'}
        </p>
        <VoteList votes={signal.votes ?? []} />
        {signal.reasons?.length ? (
          <ul className="reason-list">
            {signal.reasons.map((r: string, i: number) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        ) : null}
        {signal.aiProvider ? (
          <div className="notice-box">
            Analyst {signal.aiProvider}
            {signal.aiModel ? ` · ${signal.aiModel}` : ''}
            {signal.aiDirection ? ` · ${signal.aiDirection}` : ''}
            {signal.aiConfidence !== null && signal.aiConfidence !== undefined ? ` · ${Math.round(signal.aiConfidence)}%` : ''}
            {signal.aiFallback ? ' · fallback' : ''}
            {signal.aiReason ? ` — ${signal.aiReason}` : ''}
          </div>
        ) : null}
        {signal.actionNote ? <div className="notice-box">{signal.actionNote}</div> : null}
      </div>
    </Panel>
  );
}

function VoteList({ votes }: { votes: any[] }) {
  if (!votes.length) return <div className="muted small">No strategy votes recorded.</div>;
  return (
    <div className="stack-sm">
      {votes.map((v) => (
        <div key={v.id} className="stack-sm">
          <div className="row spread">
            <span className="small">{v.name} <span className="dim">×{fmtNum(v.weight, 2)}</span></span>
            <span className={cx('mono small', v.direction > 0 ? 'pos' : v.direction < 0 ? 'neg' : 'muted')}>
              {v.direction > 0 ? 'LONG' : v.direction < 0 ? 'SHORT' : 'FLAT'} · {Math.round(v.confidence)}%
            </span>
          </div>
          <Meter value={v.confidence} max={100} tone={v.direction > 0 ? 'green' : v.direction < 0 ? 'red' : undefined} />
          {v.reason ? <div className="muted small">{v.reason}</div> : null}
        </div>
      ))}
    </div>
  );
}
