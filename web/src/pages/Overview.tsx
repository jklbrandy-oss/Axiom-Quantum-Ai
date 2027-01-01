import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../lib/hooks';
import { useStream } from '../lib/stream';
import {
  cx, decisionBadge, fmtNum, fmtPct, fmtPrice, fmtUsd, fmtQty,
  riskBadge, signClass, statusBadge, timeAgo,
} from '../lib/format';
import { Badge, Empty, ErrorBox, Meter, Panel, ScoreBar, Stat } from '../components/Ui';
import { EquityChart } from '../components/Charts';
import { EventsFeed, type FeedEvent } from '../components/EventsFeed';

export default function OverviewPage() {
  const { data, error, refresh } = useApi<any>('/overview', 5000);
  const { pulse, lastEvent } = useStream();
  const [live, setLive] = useState<FeedEvent[]>([]);

  useEffect(() => {
    if (pulse > 0) refresh();
  }, [pulse, refresh]);

  useEffect(() => {
    if (!lastEvent || lastEvent.type !== 'event' || !lastEvent.data?.message) return;
    const ev = lastEvent.data as FeedEvent;
    setLive((prev) => {
      if (ev.id !== undefined && prev.some((p) => p.id === ev.id)) return prev;
      return [ev, ...prev].slice(0, 40);
    });
  }, [lastEvent]);

  const events = useMemo(() => {
    const seen = new Set<number>();
    const out: FeedEvent[] = [];
    for (const e of [...live, ...((data?.events ?? []) as FeedEvent[])]) {
      if (e.id !== undefined) {
        if (seen.has(e.id)) continue;
        seen.add(e.id);
      }
      out.push(e);
    }
    return out.slice(0, 30);
  }, [live, data]);

  if (!data && !error) return <div className="empty">Loading terminal…</div>;

  const acct = data?.account ?? {};
  const regime = data?.regime;
  const market = data?.market ?? {};
  const counts = data?.scanner?.counts ?? { qualified: 0, watch: 0, avoid: 0 };
  const top = data?.scanner?.top ?? [];
  const positions = data?.positions ?? [];
  const insights = data?.insights ?? [];
  const intelligence = data?.intelligence ?? {};
  const tradeAnalysis = data?.ai?.tradeAnalysis ?? intelligence.tradeAnalysis ?? {};
  const tickers = data?.tickers ?? [];
  const signals = data?.signals?.latest ?? [];
  const curve = data?.equityCurve ?? [];
  const risk = data?.risk;

  return (
    <div className="stack">
      <ErrorBox message={error} />

      <div className="grid grid-4">
        <Stat
          label="Paper Equity"
          value={fmtUsd(acct.equity)}
          tone={signClass(acct.totalReturnPct)}
          sub={<span className={signClass(acct.totalReturnPct)}>{fmtPct(acct.totalReturnPct)} since {fmtUsd(acct.startingBalance, 0)} start</span>}
        />
        <Stat
          label="Open P&L"
          value={fmtUsd(acct.openPnl)}
          tone={signClass(acct.openPnl)}
          sub={<span>Cash {fmtUsd(acct.cash)} · {acct.openPositions ?? 0} open</span>}
        />
        <Stat
          label="Day P&L"
          value={fmtPct(acct.dayPnlPct)}
          tone={signClass(acct.dayPnlPct)}
          sub={<span>Guard {fmtPct(-(risk?.day?.maxDailyLossPct ?? 0), 1, false)} max loss</span>}
        />
        <Stat
          label="Scanner Pulse"
          value={`${counts.qualified} qualified`}
          sub={<span>{counts.watch} watch · {counts.avoid} avoid · {market.tokensTracked ?? 0} tracked</span>}
        />
      </div>

      <div className="ticker-tape">
        {tickers.map((t: any) => (
          <span key={t.symbol}>
            <span className="pair">{t.symbol}</span>
            {fmtPrice(t.price)}{' '}
            <span className={signClass(t.change24h)}>{fmtPct(t.change24h)}</span>
          </span>
        ))}
      </div>

      <div className="grid grid-3">
        <Panel
          className="span-2"
          title="Equity Curve"
          actions={<span className="muted small">{curve.length} points · max DD {fmtPct(acct.maxDrawdownPct, 2, false)}</span>}
        >
          <EquityChart points={curve} height={170} />
        </Panel>

        <Panel
          title="Market Regime"
          actions={regime ? <Badge tone={regime.code === 'RISK_OFF' || regime.code === 'HIGH_VOLATILITY' ? 'amber' : 'green'}>{regime.label ?? regime.code}</Badge> : null}
        >
          {regime ? (
            <div className="stack-sm">
              <div className="row spread">
                <span className="muted small">Confidence</span>
                <span className="mono small">{Math.round((regime.confidence <= 1 ? regime.confidence * 100 : regime.confidence))}%</span>
              </div>
              <Meter value={regime.confidence <= 1 ? regime.confidence * 100 : regime.confidence} tone="green" />
              <p className="text">{regime.summary}</p>
              <dl className="kv">
                <dt>BTC 24h</dt>
                <dd className={signClass(regime.metrics?.btcChange24h)}>{fmtPct(regime.metrics?.btcChange24h)}</dd>
                <dt>Breadth</dt>
                <dd>{fmtPct(regime.metrics?.breadthPct, 0, false)}</dd>
                <dt>Avg RSI</dt>
                <dd>{regime.metrics?.avgRsi !== undefined ? regime.metrics.avgRsi.toFixed(1) : '—'}</dd>
                <dt>Avg ATR</dt>
                <dd>{regime.metrics?.avgAtrPct !== undefined ? `${(regime.metrics.avgAtrPct * 100).toFixed(2)}%` : '—'}</dd>
                <dt>Avg 24h</dt>
                <dd className={signClass(regime.metrics?.avgChange24h)}>{fmtPct(regime.metrics?.avgChange24h)}</dd>
              </dl>
            </div>
          ) : (
            <Empty>Regime is computed on the first engine tick.</Empty>
          )}
        </Panel>
      </div>
      <div className="grid grid-2">
        <Panel title="Top Opportunities" actions={<span className="muted small">Quant score · top {top.length} of {market.tokensTracked ?? 0}</span>}>
          {top.length === 0 ? (
            <Empty>Waiting for the first scan. Start the engine or trigger a tick.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Symbol</th>
                    <th className="right">Price</th>
                    <th className="right">24h</th>
                    <th>Quant</th>
                    <th>Risk</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {top.map((s: any) => (
                    <tr key={s.symbol}>
                      <td className="sym">{s.symbol}</td>
                      <td className="right mono">{fmtPrice(s.price)}</td>
                      <td className={cx('right mono', signClass(s.change24h))}>{fmtPct(s.change24h)}</td>
                      <td><ScoreBar score={s.quantScore} /></td>
                      <td><span className={cx('badge', riskBadge(s.riskLevel))}>{s.riskLevel}</span></td>
                      <td><span className={cx('badge', statusBadge(s.status))}>{s.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel
          title="AI Intelligence"
          actions={
            <Badge
              tone={tradeAnalysis.degraded ? 'amber' : tradeAnalysis.provider === 'deepseek' || intelligence.provider === 'deepseek' ? 'purple' : 'muted'}
            >
              {tradeAnalysis.degraded
                ? `DeepSeek degraded (${tradeAnalysis.degradeReason ?? 'UNKNOWN'}) · fail-closed`
                : tradeAnalysis.provider === 'deepseek' || intelligence.provider === 'deepseek'
                  ? `DeepSeek brain · ${tradeAnalysis.model ?? intelligence.model ?? 'deepseek-chat'}`
                  : 'DeepSeek not configured'}
            </Badge>
          }
        >
          {insights.length === 0 ? (
            <Empty>Insights are generated on each engine tick.</Empty>
          ) : (
            <div className="stack-sm">
              {insights.map((ins: any) => (
                <div key={ins.id} className={cx('insight', ins.severity === 'warn' && 'warn')}>
                  <div className="row spread">
                    <span className="insight-title">{ins.title}</span>
                    <Badge tone={ins.severity === 'warn' ? 'amber' : ins.severity === 'error' ? 'red' : 'cyan'}>{ins.kind}</Badge>
                  </div>
                  <p className="text">{ins.body}</p>
                  <span className="dim small">
                    {timeAgo(ins.ts)} · confidence {Math.round(ins.confidence <= 1 ? ins.confidence * 100 : ins.confidence)}%
                    {ins.symbol ? ` · ${ins.symbol}` : ''} · analyst {ins.meta?.provider ?? 'heuristic'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
      <div className="grid grid-2">
        <Panel title="Open Positions" actions={<span className="muted small">{positions.length} open · unrealized {fmtUsd(acct.openPnl)}</span>}>
          {positions.length === 0 ? (
            <Empty>No open paper positions.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Symbol</th>
                    <th className="right">Qty</th>
                    <th className="right">Entry</th>
                    <th className="right">Mark</th>
                    <th className="right">Unrealized</th>
                    <th className="right">Stop</th>
                    <th className="right">Age</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((p: any) => (
                    <tr key={p.id}>
                      <td className="sym">
                        {p.symbol}
                        <small>{p.strategy}</small>
                      </td>
                      <td className="right mono">{fmtQty(p.qty)}</td>
                      <td className="right mono">{fmtPrice(p.entryPrice)}</td>
                      <td className="right mono">{fmtPrice(p.marketPrice)}</td>
                      <td className={cx('right mono', signClass(p.unrealizedPnl))}>
                        {fmtUsd(p.unrealizedPnl)} <span className="small">({fmtPct(p.unrealizedPnlPct)})</span>
                      </td>
                      <td className="right mono muted">{fmtPrice(p.stopLoss)}</td>
                      <td className="right muted">{timeAgo(p.openedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel
          title="Live Activity"
          actions={
            <span className={cx('row small', lastEvent ? 'pos' : 'muted')}>
              <span className={cx('dot', lastEvent && 'dot-live')} />
              stream
            </span>
          }
        >
          <EventsFeed events={events} />
        </Panel>
      </div>

      <Panel
        title="Latest Signals by Symbol"
        actions={
          <span className="muted small">
            {data?.signals?.stats?.total ?? 0} signals in 24h · {data?.signals?.stats?.acted ?? 0} executed · avg confidence{' '}
            {Math.round(data?.signals?.stats?.avgConfidence ?? 0)}
          </span>
        }
      >
        {signals.length === 0 ? (
          <Empty>No signals recorded yet. Start the engine or trigger a tick.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th>Decision</th>
                  <th className="right">Confidence</th>
                  <th className="right">Score</th>
                  <th>Regime</th>
                  <th>Top reason</th>
                  <th className="right">Age</th>
                </tr>
              </thead>
              <tbody>
                {signals.map((s: any) => (
                  <tr key={s.id}>
                    <td className="sym">{s.symbol}</td>
                    <td>
                      <span className={cx('badge', decisionBadge(s.decision))}>{s.decision}</span>
                      {s.acted ? <span className="dim small"> acted</span> : null}
                    </td>
                    <td className="right mono">{Math.round(s.confidence)}</td>
                    <td className="right mono">
                      {s.score >= 0 ? '+' : ''}
                      {fmtNum(s.score, 2)}
                    </td>
                    <td className="muted">{regimeCodeLabel(s.regime)}</td>
                    <td className="muted small">{s.reasons?.[0] ?? s.actionNote ?? '—'}</td>
                    <td className="right muted">{timeAgo(s.ts)}</td>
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

function regimeCodeLabel(code: string): string {
  if (!code) return '—';
  const map: Record<string, string> = {
    RISK_ON_TREND: 'Risk-On',
    RISK_OFF: 'Risk-Off',
    HIGH_VOLATILITY: 'High Vol',
    CHOP: 'Chop',
  };
  return map[code] ?? code;
}
