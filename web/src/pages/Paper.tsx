import { useEffect, useMemo, useState } from 'react';
import { apiPost } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useStream } from '../lib/stream';
import { cx, fmtDateTime, fmtNum, fmtPct, fmtPrice, fmtQty, fmtUsd, signClass, timeAgo } from '../lib/format';
import { Badge, Empty, ErrorBox, Meter, Notice, Panel, Stat, Tabs } from '../components/Ui';
import { EquityChart } from '../components/Charts';

type ResultFilter = 'all' | 'wins' | 'losses';
type RangeFilter = 'all' | '24h' | '7d' | '30d';
const PAGE_SIZES = [50, 100, 200];

export default function PaperPage() {
  const { data, error, refresh, loading } = useApi<any>('/paper', 5000);
  const { pulse } = useStream();
  const scanner = useApi<any>('/scanner', 15000);
  const symbolList: string[] = useMemo(() => (scanner.data?.scans ?? []).map((s: any) => s.symbol), [scanner.data]);

  const [side, setSide] = useState<'BUY' | 'SELL'>('BUY');
  const [symbol, setSymbol] = useState('SOL');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Trade History (closed paper round trips) filters + paging.
  const [result, setResult] = useState<ResultFilter>('all');
  const [range, setRange] = useState<RangeFilter>('all');
  const [pageSize, setPageSize] = useState(50);
  const [offset, setOffset] = useState(0);
  const history = useApi<any>(`/trades?limit=${pageSize}&offset=${offset}&result=${result}&range=${range}`, 10000);

  useEffect(() => {
    if (pulse > 0) {
      refresh();
      history.refresh();
    }
  }, [pulse, refresh, history.refresh]);

  const acct = data?.account ?? {};
  const positions: any[] = data?.positions ?? [];
  const orders: any[] = data?.orders ?? [];
  const trades: any[] = history.data?.trades ?? [];
  const histTotal = Number(history.data?.total ?? 0);
  const histStats: Record<string, any> = history.data?.stats ?? {};
  const curve: any[] = data?.equityCurve ?? [];
  const riskConfig = data?.riskConfig ?? {};

  async function send(path: string, body: unknown, okMsg: string) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await apiPost(path, body);
      setMsg(okMsg);
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  function submitOrder() {
    void send('/paper/order', { side, symbol, note: note.trim() || undefined }, `${side} order submitted for ${symbol}`);
    setNote('');
  }

  function closePosition(id: number, sym: string) {
    void send('/paper/close', { positionId: id }, `Closed ${sym}`);
  }

  function closeAll() {
    if (!positions.length) return;
    if (!window.confirm(`Close ${positions.length} open paper position(s) at market?`)) return;
    void send('/paper/close-all', {}, 'All paper positions closed');
  }

  function resetAccount() {
    if (!window.confirm('Reset the paper account? All positions, orders and history will be cleared.')) return;
    void send('/paper/reset', {}, 'Paper account reset to starting balance');
  }

  function changeResult(v: ResultFilter) {
    setResult(v);
    setOffset(0);
  }

  function changeRange(v: RangeFilter) {
    setRange(v);
    setOffset(0);
  }

  function changePageSize(n: number) {
    setPageSize(n);
    setOffset(0);
  }
  if (!data && loading) return <div className="empty">Loading paper account…</div>;

  return (
    <div className="stack">
      <ErrorBox message={error} />

      <div className="grid grid-4">
        <Stat
          label="Paper Equity"
          value={fmtUsd(acct.equity)}
          tone={signClass(acct.totalReturnPct)}
          sub={<span className={signClass(acct.totalReturnPct)}>{fmtPct(acct.totalReturnPct)} vs {fmtUsd(acct.startingBalance, 0)} start</span>}
        />
        <Stat label="Cash" value={fmtUsd(acct.cash)} sub={<span>Positions {fmtUsd(acct.positionsValue)}</span>} />
        <Stat
          label="Open P&L"
          value={fmtUsd(acct.openPnl)}
          tone={signClass(acct.openPnl)}
          sub={<span>{acct.openPositions ?? 0} open · day {fmtPct(acct.dayPnlPct)}</span>}
        />
        <Stat
          label="Realized P&L"
          value={fmtUsd(acct.realizedPnl)}
          tone={signClass(acct.realizedPnl)}
          sub={<span>{acct.totalTrades ?? 0} trades · win {fmtPct(acct.winRate, 1, false)} · PF {fmtNum(acct.profitFactor, 2)}</span>}
        />
      </div>

      <div className="grid grid-3">
        <Panel
          className="span-2"
          title="Open Positions"
          actions={
            <>
              <button type="button" className="btn btn-sm btn-danger" disabled={busy || !positions.length} onClick={closeAll}>
                Close All
              </button>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={refresh}>
                Refresh
              </button>
            </>
          }
        >
          {positions.length === 0 ? (
            <Empty>No open paper positions. The engine opens risk-sized longs when a qualified signal fires, or place a manual order.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Symbol</th>
                    <th>Strategy</th>
                    <th className="right">Qty</th>
                    <th className="right">Entry</th>
                    <th className="right">Market</th>
                    <th className="right">Value</th>
                    <th className="right">Unrealized</th>
                    <th className="right">Stop / TP</th>
                    <th className="right">Age</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {positions.map((p) => (
                    <tr key={p.id}>
                      <td className="sym">{p.symbol}</td>
                      <td className="muted small">{p.strategy}{p.source === 'manual' ? ' (manual)' : ''}</td>
                      <td className="right mono">{fmtQty(p.qty)}</td>
                      <td className="right mono">{fmtPrice(p.entryPrice)}</td>
                      <td className="right mono">{fmtPrice(p.marketPrice)}</td>
                      <td className="right mono">{fmtUsd(p.marketValue)}</td>
                      <td className={cx('right mono', signClass(p.unrealizedPnl))}>
                        {fmtUsd(p.unrealizedPnl)}
                        <div className="small">{fmtPct(p.unrealizedPnlPct)}</div>
                      </td>
                      <td className="right mono small">
                        <span className="neg">{fmtPrice(p.stopLoss)}</span>
                        <div className="pos">{fmtPrice(p.takeProfit)}</div>
                      </td>
                      <td className="right muted small">{timeAgo(p.openedAt)}</td>
                      <td className="right">
                        <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => closePosition(p.id, p.symbol)}>
                          Close
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
        <Panel title="Manual Paper Order" actions={<Badge tone="cyan">simulated</Badge>}>
          <div className="stack-sm">
            <Tabs<'BUY' | 'SELL'>
              value={side}
              onChange={setSide}
              options={[
                { id: 'BUY', label: 'Buy / Open Long' },
                { id: 'SELL', label: 'Sell / Close' },
              ]}
            />
            <label className="field">
              <span className="field-label">Symbol</span>
              <select className="select" value={symbol} onChange={(e) => setSymbol(e.target.value)}>
                {(symbolList.length ? symbolList : ['SOL']).map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Note (optional)</span>
              <input className="input" value={note} maxLength={140} placeholder="Reason for this paper order" onChange={(e) => setNote(e.target.value)} />
            </label>
            <button type="button" className={cx('btn', side === 'BUY' ? 'btn-primary' : 'btn-danger')} disabled={busy} onClick={submitOrder}>
              {busy ? 'Sending…' : side === 'BUY' ? `Open Paper Long · ${symbol}` : `Close Paper Position · ${symbol}`}
            </button>
            {msg ? <Notice>{msg}</Notice> : null}
            {err ? <ErrorBox message={err} /> : null}
            <dl className="kv">
              <dt>Risk / trade</dt>
              <dd>{fmtNum(riskConfig.riskPerTradePct, 2)}%</dd>
              <dt>Max position</dt>
              <dd>{fmtNum(riskConfig.maxPositionPct, 1)}% of equity</dd>
              <dt>Max open</dt>
              <dd>{riskConfig.maxOpenPositions ?? '—'}</dd>
              <dt>Stop multiple</dt>
              <dd>{fmtNum(riskConfig.stopAtrMultiple, 1)}× ATR</dd>
              <dt>Reward : risk</dt>
              <dd>{fmtNum(riskConfig.rewardRiskRatio, 2)}</dd>
            </dl>
            <div className="row spread" style={{ marginTop: 4 }}>
              <span className="muted small">Orders are sized by the risk manager from ATR stops.</span>
            </div>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={resetAccount}>
              Reset Paper Account
            </button>
          </div>
        </Panel>
      </div>
      <Panel
        title="Account Equity"
        actions={<span className="muted small">{curve.length} points · max DD {fmtPct(acct.maxDrawdownPct, 2, false)}</span>}
      >
        <EquityChart points={curve} height={160} />
      </Panel>

      <Panel
        title="Execution Log"
        actions={<span className="muted small">{orders.length} fill(s) · latest 80 shown</span>}
      >
        {orders.length === 0 ? (
            <Empty>No paper orders yet.</Empty>
          ) : (
            <div className="table-wrap" style={{ maxHeight: 420 }}>
              <table className="data">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Symbol</th>
                    <th>Side</th>
                    <th>Type</th>
                    <th className="right">Qty</th>
                    <th className="right">Price</th>
                    <th className="right">Notional</th>
                    <th className="right">Fee</th>
                    <th>Status</th>
                    <th>Source</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.id}>
                      <td className="mono small muted">{timeAgo(o.ts)}</td>
                      <td className="sym">{o.symbol}</td>
                      <td><span className={cx('badge', o.side === 'BUY' ? 'badge-green' : 'badge-red')}>{o.side}</span></td>
                      <td className="muted small">{o.orderType}</td>
                      <td className="right mono">{fmtQty(o.qty)}</td>
                      <td className="right mono">{fmtPrice(o.price)}</td>
                      <td className="right mono">{fmtUsd(o.notional)}</td>
                      <td className="right mono">{fmtUsd(o.fee)}</td>
                      <td className="small">{o.status}</td>
                      <td className="muted small">{o.source}</td>
                      <td className="muted small">{o.note ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
        )}
      </Panel>

      {/* Trade History: closed paper round trips from GET /api/trades (newest first). */}
      <Panel
        title="Trade History"
        actions={
          <>
            <Tabs<ResultFilter>
              value={result}
              onChange={changeResult}
              options={[
                { id: 'all', label: 'All' },
                { id: 'wins', label: 'Wins' },
                { id: 'losses', label: 'Losses' },
              ]}
            />
            <Tabs<RangeFilter>
              value={range}
              onChange={changeRange}
              options={[
                { id: 'all', label: 'All time' },
                { id: '24h', label: '24h' },
                { id: '7d', label: '7d' },
                { id: '30d', label: '30d' },
              ]}
            />
            <select className="select" value={pageSize} onChange={(e) => changePageSize(Number(e.target.value))}>
              {PAGE_SIZES.map((n) => (
                <option key={n} value={n}>{n} / page</option>
              ))}
            </select>
          </>
        }
      >
        <div className="stack-sm">
          <ErrorBox message={history.error} />
          <div className="row spread wrap">
            <span className="muted small">
              Showing {trades.length} of {histTotal} closed · {histStats.wins ?? 0}W / {histStats.losses ?? 0}L · win{' '}
              {fmtPct(histStats.winRate, 1, false)} · net {fmtUsd(histStats.netPnlUsd)}
            </span>
            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={offset <= 0}
                onClick={() => setOffset(Math.max(0, offset - pageSize))}
              >
                Newer
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={offset + trades.length >= histTotal}
                onClick={() => setOffset(offset + pageSize)}
              >
                Older
              </button>
            </div>
          </div>
          {trades.length === 0 ? (
            <Empty>No closed trades match this filter.</Empty>
          ) : (
            <div className="table-wrap" style={{ maxHeight: 520 }}>
              <table className="data">
                <thead>
                  <tr>
                    <th>Closed</th>
                    <th>Symbol</th>
                    <th>Strategy</th>
                    <th>Side</th>
                    <th className="right">Qty</th>
                    <th className="right">Entry</th>
                    <th className="right">Exit</th>
                    <th>Exit Reason</th>
                    <th className="right">P&L</th>
                    <th className="right">P&L %</th>
                    <th>Result</th>
                    <th className="right">Held</th>
                  </tr>
                </thead>
                <tbody>
                  {trades.map((t) => (
                    <tr key={t.id}>
                      <td className="mono small">
                        {fmtDateTime(t.closedAt)}
                        <div className="muted">{timeAgo(t.closedAt)}</div>
                      </td>
                      <td className="sym">{t.symbol}</td>
                      <td className="muted small">
                        {t.strategy ?? '—'}
                        {t.source === 'manual' ? ' (manual)' : ''}
                      </td>
                      <td className="muted small">{t.side}</td>
                      <td className="right mono">{fmtQty(t.qty)}</td>
                      <td className="right mono">{fmtPrice(t.entryPrice)}</td>
                      <td className="right mono">{fmtPrice(t.exitPrice)}</td>
                      <td className="muted small">{String(t.exitReason ?? '—').replace(/_/g, ' ')}</td>
                      <td className={cx('right mono', signClass(t.pnlUsd))}>{fmtUsd(t.pnlUsd)}</td>
                      <td className={cx('right mono', signClass(t.pnlPct))}>{fmtPct(t.pnlPct)}</td>
                      <td>
                        <Badge tone={t.isWin ? 'green' : 'red'}>{t.isWin ? 'WIN' : 'LOSS'}</Badge>
                      </td>
                      <td className="right muted small">{t.holdMinutes != null ? `${t.holdMinutes}m` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
}
