import { useEffect, useMemo, useState } from 'react';
import { apiGet, apiPost } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useStream } from '../lib/stream';
import { cx, fmtCompact, fmtDateTime, fmtNum, fmtPct, fmtPrice, fmtTime, fmtUsd, signClass } from '../lib/format';
import { Badge, Empty, ErrorBox, Notice, Panel, Stat } from '../components/Ui';
import { EquityChart } from '../components/Charts';

const BAR_OPTIONS = [240, 480, 960, 1500];

export default function BacktestPage() {
  const { data: scanData } = useApi<any>('/scanner', 15000);
  const { data: listData, refresh: refreshList } = useApi<any>('/backtests?limit=25', 10000);
  const { pulse } = useStream();

  const symbols = useMemo<string[]>(() => {
    const list: string[] = (scanData?.scans ?? []).map((s: any) => s.symbol);
    return list.length ? list : ['SOL', 'BTC', 'ETH'];
  }, [scanData]);

  const [symbol, setSymbol] = useState('SOL');
  const [bars, setBars] = useState(480);
  const [capital, setCapital] = useState('10000');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);

  useEffect(() => {
    if (pulse > 0) refreshList();
  }, [pulse, refreshList]);

  useEffect(() => {
    if (symbols.length && !symbols.includes(symbol)) setSymbol(symbols[0]);
  }, [symbols, symbol]);

  async function run() {
    setBusy(true);
    setErr(null);
    try {
      const res = await apiPost<any>('/backtest', {
        symbol,
        bars,
        startingCapital: Number(capital) || 10000,
      });
      setResult(res.backtest ?? null);
      refreshList();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Backtest failed');
    } finally {
      setBusy(false);
    }
  }

  async function loadRun(id: number) {
    setBusy(true);
    setErr(null);
    try {
      const res = await apiGet<any>(`/backtests/${id}`);
      setResult(res.backtest ?? null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Load failed');
    } finally {
      setBusy(false);
    }
  }

  const runs: any[] = listData?.backtests ?? [];
  const trades: any[] = result?.trades ?? [];
  const curve: any[] = result?.equityCurve ?? [];

  return (
    <div className="stack">
      <ErrorBox message={err} />

      <Panel title="Run Backtest" actions={<Badge tone="cyan">simulated 5m bars</Badge>}>
        <div className="stack-sm">
          <div className="form-grid-3">
            <label className="field">
              <span className="field-label">Symbol</span>
              <select className="select" value={symbol} onChange={(e) => setSymbol(e.target.value)}>
                {symbols.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Bars</span>
              <select className="select" value={bars} onChange={(e) => setBars(Number(e.target.value))}>
                {BAR_OPTIONS.map((b) => (
                  <option key={b} value={b}>
                    {b} bars ({Math.round((b * 5) / 60)}h)
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Starting Capital</span>
              <input className="input mono" type="number" min={100} step={100} value={capital} onChange={(e) => setCapital(e.target.value)} />
              <span className="dim small">USD</span>
            </label>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void run()}>
              {busy ? 'Running…' : 'Run Backtest'}
            </button>
            <span className="muted small">Uses the current enabled strategies, weights and risk settings. Runs are saved to the backtests log.</span>
          </div>
        </div>
      </Panel>
      {result ? (
        <>
          <div className="row spread">
            <div className="row" style={{ gap: 8 }}>
              <Badge tone="cyan">{result.symbol}</Badge>
              <span className="muted small">{result.name}</span>
              <span className="dim small">
                {result.bars} bars · tested {result.testedBars} · {fmtCompact(result.startingCapital)} → {fmtCompact(result.finalEquity)}
              </span>
            </div>
            <span className="mono dim small">
              {result.id ? `run #${result.id} · ` : ''}
              {result.period ? `${fmtDateTime(result.period.from)} → ${fmtDateTime(result.period.to)}` : fmtDateTime(result.ts)}
            </span>
          </div>

          <div className="grid grid-4">
            <Stat
              label="Total Return"
              value={fmtPct(result.totalReturnPct)}
              tone={signClass(result.totalReturnPct)}
              sub={<span>Buy &amp; hold {fmtPct(result.buyHoldReturnPct)}</span>}
            />
            <Stat
              label="Max Drawdown"
              value={fmtPct(result.maxDrawdownPct)}
              tone="neg"
              sub={<span>Exposure {fmtPct(result.exposurePct, 1, false)}</span>}
            />
            <Stat
              label="Win Rate"
              value={fmtPct(result.winRate, 1, false)}
              sub={<span>{result.wins ?? 0}W / {result.losses ?? 0}L of {result.totalTrades ?? 0} trades</span>}
            />
            <Stat
              label="Profit Factor"
              value={fmtNum(result.profitFactor, 2)}
              tone={result.profitFactor >= 1 ? 'pos' : 'neg'}
              sub={<span>Expectancy {fmtUsd(result.expectancyUsd)} / trade</span>}
            />
          </div>

          <div className="grid grid-2">
            <Panel title="Equity Curve" actions={<span className="muted small">{fmtCompact(result.finalEquity)} final</span>}>
              <EquityChart points={curve} height={190} />
              <div className="row spread small muted" style={{ marginTop: 8 }}>
                <span>Avg trade {fmtPct(result.avgTradePct)}</span>
                <span>Best {fmtPct(result.bestTradePct)}</span>
                <span>Worst {fmtPct(result.worstTradePct)}</span>
              </div>
            </Panel>

            <div className="stack">
              <Panel title="Exit Breakdown">
                {Object.keys(result.exitBreakdown ?? {}).length === 0 ? (
                  <Empty>No trades closed during this run.</Empty>
                ) : (
                  <div className="list">
                    {Object.entries(result.exitBreakdown ?? {}).map(([reason, count]) => (
                      <div key={reason} className="list-row">
                        <span className="small">{reason.replace(/_/g, ' ')}</span>
                        <span className="mono small">{String(count)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </Panel>
              <Panel title="Assumptions">
                <ul className="reason-list">
                  {(result.config?.assumptions ?? []).map((a: string, i: number) => (
                    <li key={i}>{a}</li>
                  ))}
                </ul>
                <div className="dim small" style={{ marginTop: 8 }}>
                  Fees {result.config?.fees?.feeBps ?? '—'} bps · slippage {result.config?.fees?.slippageBps ?? '—'} bps · strategies{' '}
                  {(result.config?.strategies ?? []).join(', ') || '—'}
                </div>
              </Panel>
            </div>
          </div>
          <Panel title="Trades" actions={<span className="muted small">last {trades.length} of {result.totalTrades ?? 0} · newest first</span>}>
            {trades.length === 0 ? (
              <Empty>No trades were taken in this run. Try more bars or looser thresholds.</Empty>
            ) : (
              <div className="table-wrap" style={{ maxHeight: 420 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>Entry</th>
                      <th>Exit</th>
                      <th className="right">Entry Price</th>
                      <th className="right">Exit Price</th>
                      <th className="right">Qty</th>
                      <th className="right">P&L</th>
                      <th className="right">Return</th>
                      <th className="right">Bars</th>
                      <th>Reason</th>
                      <th>Strategy</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...trades].reverse().map((t, i) => (
                      <tr key={`${t.entryTs}-${i}`}>
                        <td className="mono small muted">{fmtTime(t.entryTs)}</td>
                        <td className="mono small muted">{fmtTime(t.exitTs)}</td>
                        <td className="right mono">{fmtPrice(t.entryPrice)}</td>
                        <td className="right mono">{fmtPrice(t.exitPrice)}</td>
                        <td className="right mono">{fmtNum(t.qty, 2)}</td>
                        <td className={cx('right mono', signClass(t.pnl))}>{fmtUsd(t.pnl)}</td>
                        <td className={cx('right mono', signClass(t.pnlPct))}>{fmtPct(t.pnlPct)}</td>
                        <td className="right mono">{t.barsHeld}</td>
                        <td>
                          <Badge tone={t.pnl > 0 ? 'green' : 'red'}>{(t.reason ?? '').replace(/_/g, ' ')}</Badge>
                        </td>
                        <td className="small">{t.strategy ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </>
      ) : (
        <Panel title="Results">
          <Empty>No backtest loaded yet. Pick a symbol and bar count above, then press Run Backtest.</Empty>
        </Panel>
      )}
      <Panel title="Saved Runs" actions={<span className="muted small">{runs.length} stored backtests</span>}>
        {runs.length === 0 ? (
          <Empty>No saved backtests yet. Completed runs are persisted with their config and summary metrics.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Run At</th>
                  <th>Symbol</th>
                  <th className="right">Bars</th>
                  <th className="right">Return</th>
                  <th className="right">Buy &amp; Hold</th>
                  <th className="right">Win Rate</th>
                  <th className="right">Profit Factor</th>
                  <th className="right">Max DD</th>
                  <th className="right">Trades</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => {
                  const s = r.summary ?? {};
                  return (
                    <tr key={r.id}>
                      <td className="mono muted">#{r.id}</td>
                      <td className="mono small muted">{fmtDateTime(r.ts)}</td>
                      <td className="sym">{r.symbol}</td>
                      <td className="right mono">{r.config?.bars ?? '—'}</td>
                      <td className={cx('right mono', signClass(s.totalReturnPct))}>{fmtPct(s.totalReturnPct)}</td>
                      <td className={cx('right mono', signClass(s.buyHoldReturnPct))}>{fmtPct(s.buyHoldReturnPct)}</td>
                      <td className="right mono">{fmtPct(s.winRate, 1, false)}</td>
                      <td className="right mono">{fmtNum(s.profitFactor, 2)}</td>
                      <td className="right mono neg">{fmtPct(s.maxDrawdownPct)}</td>
                      <td className="right mono">{s.totalTrades ?? 0}</td>
                      <td className="right">
                        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void loadRun(r.id)}>
                          Load
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
