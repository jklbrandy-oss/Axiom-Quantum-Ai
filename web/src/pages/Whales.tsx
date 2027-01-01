import { useEffect, useMemo } from 'react';
import { useApi } from '../lib/hooks';
import { useStream } from '../lib/stream';
import { cx, fmtCompact, fmtNum, fmtPct, fmtPrice, signClass, timeAgo } from '../lib/format';
import { Badge, Empty, ErrorBox, Panel, Stat } from '../components/Ui';
import { DivergingBar } from '../components/Charts';

export default function WhalesPage() {
  const { data, error, refresh } = useApi<any>('/whales?limit=80', 5000);
  const { pulse } = useStream();

  useEffect(() => {
    if (pulse > 0) refresh();
  }, [pulse, refresh]);

  const summary = data?.summary ?? {};
  const wallets: any[] = data?.wallets ?? [];
  const flows: any[] = data?.flows ?? [];
  const activity: any[] = data?.activity ?? [];

  const maxFlow = useMemo(() => Math.max(1, ...flows.map((f) => Math.abs(Number(f.netUsd) || 0))), [flows]);
  const sortedFlows = useMemo(() => [...flows].sort((a, b) => Number(b.netUsd) - Number(a.netUsd)), [flows]);

  const netFlow = Number(summary.netFlowUsd ?? 0);

  return (
    <div className="stack">
      <ErrorBox message={error} />

      <div className="grid grid-4">
        <Stat
          label="Wallets Tracked"
          value={summary.walletsTracked ?? wallets.length}
          sub={<span>{fmtCompact(summary.totalTrackedUsd)} combined balance</span>}
        />
        <Stat label="Whale Buy Volume" value={fmtCompact(summary.buyVolumeUsd)} tone="pos" sub={<span>{summary.txCount ?? 0} simulated transfers</span>} />
        <Stat label="Whale Sell Volume" value={fmtCompact(summary.sellVolumeUsd)} tone="neg" sub="Distribution pressure" />
        <Stat
          label="Net Flow"
          value={fmtCompact(netFlow)}
          tone={signClass(netFlow)}
          sub={<span>{netFlow >= 0 ? 'Accumulation bias' : 'Distribution bias'} · {summary.dataSource ?? 'simulated'} data</span>}
        />
      </div>

      <Panel
        title="Simulated Whale Ledger"
        actions={<Badge tone="amber">SIMULATED · display only · not used in any decision</Badge>}
      >
        <div className="small muted">
          No verified on-chain whale-flow feed is connected. Every number on this page comes from the built-in simulator and is
          excluded from trade decisions: DeepSeek (the sole trade-analysis brain) receives an explicit <span className="mono">UNKNOWN</span> flow
          field and the Whale Flow strategy is locked off.
        </div>
      </Panel>

      <div className="grid grid-2">
        <Panel
          title="Net Flow by Token"
          actions={<span className="muted small">{sortedFlows.length} tokens · net = buys − sells</span>}
        >
          {sortedFlows.length === 0 ? (
            <Empty>No whale flows recorded yet.</Empty>
          ) : (
            <div className="list">
              {sortedFlows.map((f) => (
                <div key={f.symbol} className="list-row" title={`buys ${fmtCompact(f.buyUsd)} · sells ${fmtCompact(f.sellUsd)}`}>
                  <span className="sym" style={{ minWidth: 64 }}>{f.symbol}</span>
                  <span className="grow">
                    <DivergingBar value={f.netUsd} max={maxFlow} />
                  </span>
                  <span className={cx('mono small', signClass(f.netUsd))} style={{ minWidth: 78, textAlign: 'right' }}>
                    {fmtCompact(f.netUsd)}
                  </span>
                  <span className="small" style={{ minWidth: 96, textAlign: 'right' }}>
                    <Badge tone={f.bias === 'ACCUMULATION' ? 'green' : f.bias === 'DISTRIBUTION' ? 'red' : 'muted'}>{f.bias}</Badge>
                  </span>
                </div>
              ))}
            </div>
          )}
        </Panel>
        <Panel title="Smart Money Bias" actions={<Badge tone={netFlow >= 0 ? 'green' : 'red'}>{netFlow >= 0 ? 'Risk-On Flow' : 'Risk-Off Flow'}</Badge>}>
          <div className="stack">
            <div>
              <div className="muted small" style={{ marginBottom: 6 }}>ACCUMULATION LEADERS</div>
              {(summary.accumulation ?? []).length === 0 ? (
                <Empty>No accumulation detected.</Empty>
              ) : (
                <div className="list">
                  {(summary.accumulation ?? []).slice(0, 5).map((a: any) => (
                    <div key={a.symbol} className="list-row">
                      <span className="sym">{a.symbol}</span>
                      <span className="mono small pos">{fmtCompact(a.netUsd)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div>
              <div className="muted small" style={{ marginBottom: 6 }}>DISTRIBUTION LEADERS</div>
              {(summary.distribution ?? []).length === 0 ? (
                <Empty>No distribution detected.</Empty>
              ) : (
                <div className="list">
                  {(summary.distribution ?? []).slice(0, 5).map((d: any) => (
                    <div key={d.symbol} className="list-row">
                      <span className="sym">{d.symbol}</span>
                      <span className="mono small neg">{fmtCompact(d.netUsd)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Panel>
      </div>
      <Panel title="Tracked Wallets" actions={<span className="muted small">{wallets.length} smart-money wallets · simulated</span>}>
        {wallets.length === 0 ? (
          <Empty>No wallets tracked.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Wallet</th>
                  <th>Tier</th>
                  <th className="right">Balance</th>
                  <th className="right">30d P&L</th>
                  <th className="right">Win Rate</th>
                  <th>Tags</th>
                  <th className="right">Last Active</th>
                </tr>
              </thead>
              <tbody>
                {wallets.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <div className="sym">{w.label}</div>
                      <div className="mono dim small" title={w.address}>
                        {String(w.address).slice(0, 10)}…{String(w.address).slice(-6)}
                      </div>
                    </td>
                    <td><Badge tone={w.tier === 'mega-whale' ? 'purple' : w.tier === 'fund' ? 'cyan' : 'muted'}>{w.tier}</Badge></td>
                    <td className="right mono">{fmtCompact(w.balanceUsd)}</td>
                    <td className={cx('right mono', signClass(w.pnl30dPct))}>{fmtPct(w.pnl30dPct, 1)}</td>
                    <td className="right mono">{fmtPct(Number(w.winRate) * 100, 0, false)}</td>
                    <td>
                      <div className="pill-list">
                        {(w.tags ?? []).map((t: string) => (
                          <span key={t} className="badge badge-muted">{t}</span>
                        ))}
                      </div>
                    </td>
                    <td className="right muted small">{timeAgo(w.lastActiveAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Whale Activity" actions={<span className="muted small">{activity.length} recent transfers</span>}>
        {activity.length === 0 ? (
          <Empty>No whale activity recorded yet.</Empty>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 420 }}>
            <table className="data">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Wallet</th>
                  <th>Token</th>
                  <th>Side</th>
                  <th className="right">Amount</th>
                  <th className="right">Tokens</th>
                  <th>Tx</th>
                </tr>
              </thead>
              <tbody>
                {activity.map((a) => (
                  <tr key={a.id}>
                    <td className="mono small muted">{timeAgo(a.ts)}</td>
                    <td>
                      <span className="small">{a.wallet}</span>
                      <span className="dim small"> · {a.walletTier}</span>
                    </td>
                    <td className="sym">{a.symbol}</td>
                    <td><Badge tone={a.side === 'BUY' ? 'green' : 'red'}>{a.side}</Badge></td>
                    <td className="right mono">{fmtCompact(a.amountUsd)}</td>
                    <td className="right mono">{fmtNum(a.amountToken, 2)}</td>
                    <td className="mono dim small">{a.txRef}</td>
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
