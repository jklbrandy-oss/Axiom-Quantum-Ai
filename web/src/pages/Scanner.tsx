import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../lib/hooks';
import { useStream } from '../lib/stream';
import { cx, fmtCompact, fmtPct, fmtPrice, riskBadge, signClass, statusBadge, timeAgo } from '../lib/format';
import { Badge, Empty, ErrorBox, Meter, Panel, ScoreBar, Stat, Tabs } from '../components/Ui';

type Filter = 'ALL' | 'QUALIFIED' | 'WATCH' | 'AVOID';

export default function ScannerPage() {
  const { data, error, refresh } = useApi<any>('/scanner', 5000);
  const { pulse } = useStream();
  const [filter, setFilter] = useState<Filter>('ALL');
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (pulse > 0) refresh();
  }, [pulse, refresh]);

  const scans: any[] = data?.scans ?? [];
  const counts = data?.counts ?? { qualified: 0, watch: 0, avoid: 0 };
  const config = data?.config ?? {};

  const rows = useMemo(() => (filter === 'ALL' ? scans : scans.filter((s) => s.status === filter)), [scans, filter]);
  const active = useMemo(() => scans.find((s) => s.symbol === selected) ?? rows[0] ?? scans[0] ?? null, [scans, rows, selected]);

  return (
    <div className="stack">
      <ErrorBox message={error} />

      <div className="grid grid-4">
        <Stat label="Qualified" value={counts.qualified} sub="Pass every scanner gate" />
        <Stat label="Watchlist" value={counts.watch} sub="Near threshold, no execution" />
        <Stat label="Avoid" value={counts.avoid} sub="Low score or high risk" />
        <Stat
          label="Scanner Thresholds"
          value={`Score ≥ ${config.minQuantScore ?? '—'}`}
          sub={<span>Liq {fmtCompact(config.minLiquidityUsd)} · Vol {fmtCompact(config.minVolume24hUsd)} · Max risk {config.maxRiskLevel}</span>}
        />
      </div>

      <Panel
        title="Quant Scanner"
        actions={<Tabs<Filter> value={filter} onChange={setFilter} options={[{ id: 'ALL', label: `All ${scans.length}` }, { id: 'QUALIFIED', label: `Qualified ${counts.qualified}` }, { id: 'WATCH', label: `Watch ${counts.watch}` }, { id: 'AVOID', label: `Avoid ${counts.avoid}` }]} />}
      >
        {rows.length === 0 ? (
          <Empty>No tokens in this bucket. The scanner refreshes on every engine tick.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Symbol</th>
                  <th className="right">Price</th>
                  <th className="right">1h</th>
                  <th className="right">24h</th>
                  <th className="right">Volume 24h</th>
                  <th className="right">Liquidity</th>
                  <th className="right">RSI</th>
                  <th>Trend</th>
                  <th className="right" title="No verified on-chain whale-flow feed is connected - the value is UNKNOWN and excluded from the quant score">Whale Flow</th>
                  <th>Quant</th>
                  <th>Risk</th>
                  <th>Status</th>
                  <th className="right">Scanned</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.symbol} onClick={() => setSelected(s.symbol)} style={{ cursor: 'pointer' }}>
                    <td className="sym">{s.symbol}</td>
                    <td className="right mono">{fmtPrice(s.price)}</td>
                    <td className={cx('right mono', signClass(s.change1h))}>{fmtPct(s.change1h)}</td>
                    <td className={cx('right mono', signClass(s.change24h))}>{fmtPct(s.change24h)}</td>
                    <td className="right mono">{fmtCompact(s.volume24h)}</td>
                    <td className="right mono">{fmtCompact(s.liquidity)}</td>
                    <td className="right mono">{s.rsi !== null && s.rsi !== undefined ? s.rsi.toFixed(1) : '—'}</td>
                    <td className="muted">{s.trend}</td>
                    <td className="right muted small">{s.data?.flowBias ?? 'UNKNOWN'}</td>
                    <td><ScoreBar score={s.quantScore} /></td>
                    <td><span className={cx('badge', riskBadge(s.riskLevel))}>{s.riskLevel}</span></td>
                    <td><span className={cx('badge', statusBadge(s.status))}>{s.status}</span></td>
                    <td className="right muted small">{timeAgo(s.ts)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {active ? (
        <div className="grid grid-2">
          <Panel
            title={`Score Breakdown · ${active.symbol}`}
            actions={<span className={cx('badge', statusBadge(active.status))}>{active.status} · quant {active.quantScore.toFixed(1)}</span>}
          >
            <div className="stack-sm">
              <ScoreLine label="Liquidity (33%)" value={active.liquidityScore} />
              <ScoreLine label="Momentum (40%)" value={active.momentumScore} />
              <ScoreLine label="Volatility (27%)" value={active.volatilityScore} />
              <div className="row spread" style={{ marginTop: 4 }}>
                <span className="muted small">Whale flow (excluded · UNKNOWN)</span>
                <span className="muted small">—</span>
              </div>
              <div className="row spread" style={{ marginTop: 4 }}>
                <span className="muted small">Composite quant score</span>
                <Badge tone={active.quantScore >= 65 ? 'green' : active.quantScore >= 45 ? 'cyan' : 'amber'}>{active.quantScore.toFixed(1)}</Badge>
              </div>
            </div>
          </Panel>

          <Panel title={`Indicators · ${active.symbol}`} actions={<span className="muted small">market cap {fmtCompact(active.marketCap)}</span>}>
            <dl className="kv">
              <dt>RSI (14)</dt>
              <dd>{active.rsi !== null && active.rsi !== undefined ? active.rsi.toFixed(1) : '—'}</dd>
              <dt>Trend</dt>
              <dd>{active.trend}</dd>
              <dt>ATR %</dt>
              <dd>{active.data?.atrPct !== null && active.data?.atrPct !== undefined ? `${(active.data.atrPct * 100).toFixed(2)}%` : '—'}</dd>
              <dt>Volume ratio</dt>
              <dd>{active.data?.volumeRatio !== null && active.data?.volumeRatio !== undefined ? active.data.volumeRatio.toFixed(2) : '—'}</dd>
              <dt>Flow bias</dt>
              <dd>{active.data?.flowBias ?? 'UNKNOWN'}</dd>
              <dt>Net whale flow</dt>
              <dd className="muted">
                {active.data?.netFlowUsd === null || active.data?.netFlowUsd === undefined ? 'UNKNOWN' : fmtCompact(active.data.netFlowUsd)}
              </dd>
              <dt>EMA 12 / EMA 26</dt>
              <dd>
                {fmtPrice(active.data?.ema12)} / {fmtPrice(active.data?.ema26)}
              </dd>
              <dt>SMA 50 / SMA 200</dt>
              <dd>
                {fmtPrice(active.data?.sma50)} / {fmtPrice(active.data?.sma200)}
              </dd>
              <dt>Risk level</dt>
              <dd>
                <span className={cx('badge', riskBadge(active.riskLevel))}>{active.riskLevel}</span>
              </dd>
            </dl>
          </Panel>
        </div>
      ) : null}
    </div>
  );
}

function ScoreLine({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <div className="row spread">
        <span className="muted small">{label}</span>
        <span className="mono small">{Math.round(value)}</span>
      </div>
      <Meter value={value} max={100} tone={value >= 65 ? 'green' : value >= 45 ? undefined : 'amber'} />
    </div>
  );
}
