import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiPost } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useStream } from '../lib/stream';
import { cx, fmtCompact, fmtNum, fmtPct, fmtPrice, signClass, timeAgo } from '../lib/format';
import { Badge, Empty, ErrorBox, Meter, Notice, Panel, Stat } from '../components/Ui';

const STATUS_TONE: Record<string, string> = {
  IN_POSITION: 'green',
  CANDIDATE: 'cyan',
  HONEYPOT_SKIP: 'red',
  NON_LIVE_SKIP: 'muted', // in the entry band but NOT in the live market feed (simulated)
  RISK_PILL_SKIP: 'red',
  SMART_MONEY_SKIP: 'amber',
  TOO_YOUNG: 'amber',
  EXPIRED: 'muted',
  ENTERED: 'green',
  EXITED: 'purple',
  SKIP: 'muted',
  CANCELLED: 'amber',
  HELD: 'amber',
};

const ACTION_TONE: Record<string, string> = { BUY: 'green', SELL: 'red', HOLD: 'amber', NO_TRADE: 'muted' };
const SM_TONE: Record<string, string> = { ACCUMULATING: 'green', DISTRIBUTING: 'red', NEUTRAL: 'muted' };

const statusTone = (status: string) => STATUS_TONE[status] ?? 'muted';
const statusLabel = (status: string) => String(status || '').replace(/_/g, ' ');

export default function NewListingsPage() {
  const { data, error, refresh } = useApi<any>('/new-listings', 5000);
  const { pulse } = useStream();
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (pulse > 0) refresh();
  }, [pulse, refresh]);

  // Re-pull the selected listing whenever the desk snapshot refreshes.
  const dataTs = data?.ts ?? 0;
  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    apiGet<any>(`/new-listings/${selected}`)
      .then((d) => {
        if (!cancelled) setDetail(d);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selected, dataTs]);

  const askDeepSeek = useCallback(
    async (symbol: string) => {
      setBusy(symbol);
      setActionError(null);
      try {
        await apiPost(`/new-listings/${symbol}/review`);
        refresh();
      } catch (e) {
        setActionError(e instanceof Error ? e.message : 'Review request failed');
      } finally {
        setBusy(null);
      }
    },
    [refresh]
  );

  const listings: any[] = data?.listings ?? [];
  const stats = data?.stats ?? {};
  const windowInfo = data?.window ?? {};
  const entryBand = windowInfo.entry ?? { label: '3h55m-4h05m', minMinutes: 235, maxMinutes: 245 };
  const rules = data?.rules ?? {};
  const riskRules = rules.risk ?? {};
  const ladder: any[] = riskRules.ladder ?? [];
  const approvals = data?.approvals ?? {};
  const approvalStats = approvals.stats ?? {};
  const ai = approvals.ai ?? {};
  const recentApprovals: any[] = approvals.recent ?? [];
  const pending: any[] = data?.pending ?? [];
  const decisions: any[] = data?.decisions ?? [];
  const smartBoard: any[] = data?.smartMoney?.board ?? [];
  const socialBoard: any[] = data?.social?.board ?? [];
  const cohort = data?.smartMoney?.cohort ?? {};
  const skipCounts = stats.skipCounts ?? {};
  const marketData = data?.marketData ?? {};
  const dataSource = data?.dataSource ?? 'simulated';

  return (
    <div className="stack">
      <ErrorBox message={error || actionError} />

      <Notice>
        <strong>New-Listing Desk (paper only).</strong> Entries fire only while a coin is ~{windowInfo.hours ?? 4}h old (entry band{' '}
        {entryBand.label}, configurable). Every launch is filtered in order: entry band → honeypot hard-skips (
        {(rules.honeypot?.rules ?? []).length || 8} rules + young-listing guard) → risk-pill ceiling (
        {rules.riskPill?.maxRiskPill ?? 20}%) → smart-money tracker (+{rules.smartMoney?.accumulatingBonusPct ?? 15}% /
        skip on distribution) → social monitor (+{rules.social?.confidenceBonusPct ?? 10}%) → DeepSeek approval (BUY / HOLD / SELL /
        NO_TRADE). Approved entries execute in the paper account only, with a{' '}
        {ladder.map((l: any) => `${l.pct}%`).join(' / ') || '1.5% / 3.0% / 4.5%'} take-profit ladder and a{' '}
        {riskRules.deskStopLossPct ?? 1.5}% stop. Live trading is not implemented.
      </Notice>

      <div className="grid grid-4">
        <Stat
          label="Listings Tracked"
          value={stats.tracked ?? listings.length}
          sub={
            <span>
              {stats.inWindow ?? windowInfo.active ?? 0} inside the {entryBand.label} entry band · {stats.waiting ?? 0} waiting ·{' '}
              {stats.expired ?? 0} expired
            </span>
          }
        />
        <Stat
          label="Candidates"
          value={stats.candidates ?? 0}
          tone={Number(stats.candidates) > 0 ? 'pos' : undefined}
          sub={
            <span>
              hard skips: honeypot {stats.honeypotSkips ?? skipCounts.honeypot ?? 0} · risk-pill {stats.riskPillSkips ?? 0} · smart-money{' '}
              {stats.smartMoneySkips ?? 0}
            </span>
          }
        />
        <Stat
          label="DeepSeek Approvals"
          value={approvalStats.total ?? 0}
          sub={
            <span>
              {approvalStats.acted ?? 0} acted · {approvalStats.byAction?.BUY ?? 0} BUY / {approvalStats.byAction?.HOLD ?? 0} HOLD · avg{' '}
              {fmtNum(approvalStats.avgDecisionConfidence ?? 0, 1)} · cache {stats.aiCache?.hits ?? 0} hits /{' '}
              {stats.aiCache?.misses ?? 0} LLM calls (TTL {stats.aiCache?.ttlMinutes ?? 5}m)
            </span>
          }
        />
        <Stat
          label="Desk Paper Entries"
          value={stats.entries ?? 0}
          tone={(stats.entries ?? 0) > 0 ? 'pos' : undefined}
          sub={
            <span>
              {stats.inPosition ?? 0} in position · {stats.pending ?? pending.length} pending · {stats.aiReviews ?? 0} AI reviews
            </span>
          }
        />
      </div>
      <Panel
        title={`New Listings - 4h Entry Band (${entryBand.label})`}
        actions={
          <>
            <Badge tone="cyan">Paper Only</Badge>
            <Badge tone={dataSource === 'dexscreener' && marketData.live ? 'green' : 'amber'}>
              Market data:{' '}
              {dataSource === 'dexscreener'
                ? `${(marketData.sources ?? ['dexscreener']).join(' + ')} (keyless${marketData.live ? '' : ' · fallback'})`
                : 'simulated'}
            </Badge>
            <Badge tone={ai.configured ? 'green' : 'amber'}>DeepSeek: {ai.mode ?? 'heuristic'}</Badge>
            <span className="muted small">
              {stats.spawns ?? 0} spawned · tick #{data?.tick ?? 0}
            </span>
          </>
        }
      >
        {listings.length === 0 ? (
          <Empty>No listings tracked yet. The desk registers launches on engine bootstrap.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Listing</th>
                  <th className="right">Age</th>
                  <th className="right">Price</th>
                  <th>Status</th>
                  <th>Honeypot</th>
                  <th className="right">Risk Pill</th>
                  <th>Smart Money</th>
                  <th>Social</th>
                  <th>DeepSeek</th>
                  <th>Paper Position</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {listings.map((row) => {
                  const hp = row.honeypot ?? {};
                  const sm = row.smartMoney ?? {};
                  const soc = row.social ?? {};
                  const aiRow = row.ai;
                  const pos = row.position;
                  const pillOver = Number(row.riskPill ?? 0) > Number(rules.riskPill?.maxRiskPill ?? 20);
                  return (
                    <tr
                      key={row.symbol}
                      className={cx('row-click', selected === row.symbol && 'selected')}
                      onClick={() => setSelected(selected === row.symbol ? null : row.symbol)}
                    >
                      <td>
                        <div className="sym">
                          {row.symbol}
                          {row.spawned ? <small>new</small> : null}
                        </div>
                        <div className="dim small">
                          {row.name} · {row.category}
                        </div>
                      </td>
                      <td className="right mono small">{fmtNum(row.ageMinutes, 0)}m</td>
                      <td className="right mono">
                        <div>{fmtPrice(row.price)}</div>
                        <div className={cx('small', signClass(row.changeSinceListingPct))}>{fmtPct(row.changeSinceListingPct, 1)}</div>
                        <div className="dim small" title={`Data source: ${row.dataSource ?? 'simulated'}${row.pairAddress ? ` · pair ${row.pairAddress}` : ''}`}>
                          {fmtCompact(row.liquidity ?? 0)} liq · {fmtCompact(row.volume24h ?? 0)} vol
                          {row.dataSource === 'dexscreener' ? ' · DEX' : ' · sim'}
                        </div>
                      </td>
                      <td>
                        <Badge tone={statusTone(row.status)}>{statusLabel(row.status)}</Badge>
                        {row.reason ? (
                          <div className="dim small" title={row.reason} style={{ maxWidth: 240 }}>
                            {row.reason}
                          </div>
                        ) : null}
                      </td>
                      <td>
                        {hp.passed ? (
                          <Badge tone="green">
                            {hp.passedCount}/{hp.ruleCount} pass
                          </Badge>
                        ) : (
                          <>
                            <Badge tone="red">HARD SKIP</Badge>
                            <div className="dim small" style={{ maxWidth: 200 }}>
                              {(hp.failedRules ?? []).map((f: any) => f.id).join(', ')}
                            </div>
                          </>
                        )}
                      </td>
                      <td className={cx('right mono', pillOver ? 'neg' : '')}>
                        {fmtNum(row.riskPill ?? 0, 0)}%<div className="dim small">{row.riskPillKey}</div>
                      </td>
                      <td>
                        <Badge tone={SM_TONE[sm.verdict] ?? 'muted'}>{sm.verdict ?? 'NEUTRAL'}</Badge>
                        <div className="small">
                          <span className={cx('mono', signClass(sm.netUsd))}>{fmtCompact(sm.netUsd ?? 0)}</span>
                          {sm.bonusPct ? <span className="pos"> +{sm.bonusPct}%</span> : null}
                        </div>
                      </td>
                      <td>
                        {soc.qualifies ? <Badge tone="green">+{soc.bonusPct}%</Badge> : <Badge tone="muted">no signal</Badge>}
                        <div className="dim small">{fmtNum(soc.score ?? 0, 0)} score</div>
                      </td>
                      <td>
                        {aiRow ? (
                          <>
                            <Badge tone={ACTION_TONE[aiRow.action] ?? 'muted'}>{aiRow.action}</Badge>
                            <div className="dim small">
                              {fmtNum(aiRow.confidence ?? 0, 1)} conf · {aiRow.provider}
                            </div>
                          </>
                        ) : (
                          <span className="muted small">awaiting review</span>
                        )}
                      </td>
                      <td>
                        {pos ? (
                          <>
                            <div className="ladder">
                              {(pos.ladder ?? []).map((l: any) => (
                                <span key={l.stage} className={cx('ladder-step', l.hit && 'hit')} title={`TP${l.stage} ${l.pct}% · ${l.qtyPct}% of size`}>
                                  {l.pct}%
                                </span>
                              ))}
                              {pos.trailActive ? <span className="ladder-step trail">trail</span> : null}
                            </div>
                            <div className={cx('small mono', signClass(pos.unrealizedPnlPct))}>{fmtPct(pos.unrealizedPnlPct, 1)}</div>
                          </>
                        ) : row.pending ? (
                          row.pending.held ? (
                            <>
                              <Badge tone="amber">HELD</Badge>
                              <div className="dim small" title={row.pending.reason} style={{ maxWidth: 220 }}>
                                {row.pending.reason ?? 'risk guard'}
                              </div>
                            </>
                          ) : (
                            <span className="warn-text small">pending approval</span>
                          )
                        ) : (
                          <span className="muted small">flat</span>
                        )}
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={busy === row.symbol}
                          onClick={() => void askDeepSeek(row.symbol)}
                        >
                          {busy === row.symbol ? 'Asking…' : 'Ask DeepSeek'}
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
      {selected ? (
        <div className="grid grid-2">
          <Panel
            title={`Honeypot & Gates - ${selected}`}
            actions={
              <>
                {detail ? <Badge tone={statusTone(detail.status)}>{statusLabel(detail.status)}</Badge> : null}
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setSelected(null)}>
                  Close
                </button>
              </>
            }
          >
            {!detail ? (
              <Empty>Loading listing detail…</Empty>
            ) : (
              <div className="stack-sm">
                <div className="rowline">
                  <Badge tone="cyan">{detail.category}</Badge>
                  <Badge tone={detail.honeypot?.passed ? 'green' : 'red'}>
                    Honeypot {detail.honeypot?.passed ? `${detail.honeypot?.passedCount}/${detail.honeypot?.ruleCount}` : 'HARD SKIP'}
                  </Badge>
                  <Badge tone={Number(detail.riskPill) > Number(rules.riskPill?.maxRiskPill ?? 20) ? 'red' : 'muted'}>
                    Risk pill {fmtNum(detail.riskPill, 0)}% ({detail.riskPillKey})
                  </Badge>
                  <Badge tone={SM_TONE[detail.smartMoney?.verdict] ?? 'muted'}>{detail.smartMoney?.verdict}</Badge>
                  <Badge tone={detail.social?.qualifies ? 'green' : 'muted'}>
                    Social {detail.social?.qualifies ? `+${detail.social?.bonusPct}%` : 'none'}
                  </Badge>
                  <span className="muted small">listed {timeAgo(detail.listedAt)}</span>
                </div>
                <div className="list">
                  {(detail.honeypot?.checks ?? []).map((c: any) => (
                    <div key={c.id} className="list-row">
                      <span className={cx('sym', c.passed ? 'pos' : 'neg')}>{c.passed ? 'PASS' : 'FAIL'}</span>
                      <span className="grow">
                        <div className="small">{c.label}</div>
                        <div className="dim small">{c.detail}</div>
                      </span>
                      <span className="mono dim small">{String(c.id)}</span>
                    </div>
                  ))}
                </div>
                <div className="small muted">{detail.honeypot?.summary}</div>
                <div className="small">
                  <span className="muted">Smart money:</span> {detail.smartMoney?.summary}
                </div>
                <div className="small">
                  <span className="muted">Social:</span> {detail.social?.summary}
                </div>
                {detail.reason ? <div className="small warn-text">{detail.reason}</div> : null}
                {detail.pending ? (
                  <div className={cx('small', detail.pending.held ? 'warn-text' : 'muted')}>
                    {detail.pending.held ? 'Paper entry HELD by risk guard: ' : 'Paper entry pending: '}
                    {detail.pending.reason ?? 'awaiting execution'}
                  </div>
                ) : null}
              </div>
            )}
          </Panel>
          <Panel
            title={`DeepSeek Review - ${selected}`}
            actions={<Badge tone={ai.configured ? 'green' : 'amber'}>{ai.mode === 'live' ? 'live API' : 'heuristic'}</Badge>}
          >
            {!detail ? (
              <Empty>Loading review…</Empty>
            ) : (
              <div className="stack-sm">
                {detail.ai ? (
                  <>
                    <div className="rowline">
                      <Badge tone={ACTION_TONE[detail.ai.action] ?? 'muted'}>{detail.ai.action}</Badge>
                      <span className="mono small">{fmtNum(detail.ai.confidence ?? 0, 1)} confidence</span>
                      <span className="muted small">
                        {detail.ai.provider} · {detail.ai.model}
                      </span>
                      {detail.ai.approvalId ? <span className="dim small">approval #{detail.ai.approvalId}</span> : null}
                    </div>
                    <div className="text">{detail.ai.rationale}</div>
                    {(detail.ai.checks ?? []).length ? (
                      <div className="list">
                        {(detail.ai.checks ?? []).map((c: any, i: number) => (
                          <div key={`${c.rule}-${i}`} className="list-row">
                            <span className={cx('sym', c.passed ? 'pos' : 'neg')}>{c.passed ? 'PASS' : 'FAIL'}</span>
                            <span className="grow">
                              <div className="small">{String(c.rule).replace(/_/g, ' ')}</div>
                              <div className="dim small">{c.detail}</div>
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <Empty>No review cached yet - press "Ask DeepSeek" or wait for the next desk tick.</Empty>
                )}
                <div>
                  <div className="muted small" style={{ marginBottom: 6 }}>
                    APPROVAL HISTORY ({detail.approvals?.length ?? 0})
                  </div>
                  {(detail.approvals ?? []).length === 0 ? (
                    <Empty>No approval rows for {selected} yet.</Empty>
                  ) : (
                    <div className="list">
                      {(detail.approvals ?? []).map((a: any) => (
                        <div key={a.id} className="list-row">
                          <span className="mono dim small">#{a.id}</span>
                          <Badge tone={ACTION_TONE[a.action] ?? 'muted'}>{a.action}</Badge>
                          <span className="mono small">{fmtNum(a.confidence, 1)}</span>
                          <span className="grow dim small" title={a.rationale}>
                            {a.rationale}
                          </span>
                          <span className="muted small">{a.acted ? 'acted' : 'logged'}</span>
                          <span className="mono dim small">{timeAgo(a.ts)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </Panel>
        </div>
      ) : null}
      <div className="grid grid-2">
        <Panel
          title="Smart Money Tracker"
          actions={
            <>
              <Badge tone="purple">{cohort.cohortSize ?? 0} wallets</Badge>
              <Badge tone="amber">+{rules.smartMoney?.accumulatingBonusPct ?? 15}% accumulation</Badge>
              <span className="muted small">simulated flow</span>
            </>
          }
        >
          {smartBoard.length === 0 ? (
            <Empty>No smart-money flow tracked yet.</Empty>
          ) : (
            <div className="list">
              {smartBoard.map((s: any) => (
                <div key={s.symbol} className="list-row">
                  <span className="sym grow">
                    {s.symbol}
                    <small>{s.category}</small>
                  </span>
                  <Badge tone={SM_TONE[s.verdict] ?? 'muted'}>{s.verdict}</Badge>
                  <span className={cx('mono small', signClass(s.netUsd))} style={{ minWidth: 64, textAlign: 'right' }}>
                    {fmtCompact(s.netUsd)}
                  </span>
                  <span className="dim small mono" style={{ minWidth: 64, textAlign: 'right' }}>
                    {s.walletsAccumulating}▲ / {s.walletsDistributing}▼
                  </span>
                  {s.skip ? (
                    <Badge tone="red">SKIP</Badge>
                  ) : s.bonusPct ? (
                    <Badge tone="green">+{s.bonusPct}%</Badge>
                  ) : (
                    <span className="muted small" style={{ minWidth: 40, textAlign: 'right' }}>
                      0%
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="small muted" style={{ marginTop: 8 }}>
            Net flow {fmtCompact(cohort.grossTrackedUsd ?? 0)} across {cohort.listingsTracked ?? 0} listings from tracked smart-money wallets.
            Accumulation adds +{rules.smartMoney?.accumulatingBonusPct ?? 15}% confidence; net distribution hard-skips the listing.
          </div>
        </Panel>

        <Panel
          title="Social Signal Monitor"
          actions={
            <>
              <Badge tone="cyan">+{rules.social?.confidenceBonusPct ?? 10}% qualifying</Badge>
              <span className="muted small">refresh 5s · polled on desk tick</span>
            </>
          }
        >
          {socialBoard.length === 0 ? (
            <Empty>No social telemetry yet.</Empty>
          ) : (
            <div className="list">
              {socialBoard.map((s: any) => (
                <div key={s.symbol} className="list-row">
                  <span className="sym grow">
                    {s.symbol}
                    <small>{s.category}</small>
                  </span>
                  <span style={{ width: 90 }}>
                    <Meter value={s.score ?? 0} max={100} tone={s.qualifies ? 'green' : s.score >= 45 ? undefined : 'amber'} />
                  </span>
                  <span className="mono small" style={{ minWidth: 30, textAlign: 'right' }}>
                    {fmtNum(s.score, 0)}
                  </span>
                  <span className="dim small" style={{ minWidth: 112, textAlign: 'right' }}>
                    {fmtCompact(s.followers)} fol · {fmtNum(s.engagementRate, 1)}%
                  </span>
                  <span className="dim small" style={{ minWidth: 118, textAlign: 'right' }}>
                    {s.mentions1h}/h {signClass(s.velocityPct)} {fmtPct(s.velocityPct, 0)}
                  </span>
                  {s.qualifies ? <Badge tone="green">+{s.bonusPct}%</Badge> : <Badge tone="muted">no signal</Badge>}
                </div>
              ))}
            </div>
          )}
          <div className="small muted" style={{ marginTop: 8 }}>
            A listing qualifies on {rules.social?.minFollowers ?? '—'}+ followers with {rules.social?.minEngagementRate ?? '—'}%+ engagement
            (or sustained mention velocity). Qualifying listings carry +{rules.social?.confidenceBonusPct ?? 10}% confidence into the
            DeepSeek approval prompt.
          </div>
        </Panel>
      </div>
      <Panel
        title="DeepSeek Approval Feed"
        actions={
          <>
            <Badge tone={ai.configured ? 'green' : 'amber'}>{ai.mode === 'live' ? `${ai.model} (live)` : 'heuristic fallback'}</Badge>
            <span className="muted small">
              {approvalStats.total ?? 0} logged · {approvalStats.acted ?? 0} executed in paper · avg decision conf{' '}
              {fmtNum(approvalStats.avgDecisionConfidence ?? 0, 1)}
            </span>
          </>
        }
      >
        {recentApprovals.length === 0 ? (
          <Empty>No approvals logged yet. DeepSeek reviews candidates as they pass the gates.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>When</th>
                  <th>Symbol</th>
                  <th>Action</th>
                  <th className="right">Confidence</th>
                  <th>Provider</th>
                  <th>Status</th>
                  <th>Rationale</th>
                </tr>
              </thead>
              <tbody>
                {recentApprovals.map((a: any) => (
                  <tr
                    key={a.id}
                    className={cx('row-click', selected === a.symbol && 'selected')}
                    onClick={() => setSelected(selected === a.symbol ? null : a.symbol)}
                  >
                    <td className="mono dim small">#{a.id}</td>
                    <td className="mono small">{timeAgo(a.ts)}</td>
                    <td className="sym">{a.symbol}</td>
                    <td>
                      <Badge tone={ACTION_TONE[a.action] ?? 'muted'}>{a.action}</Badge>
                    </td>
                    <td className="right mono">{fmtNum(a.confidence, 1)}</td>
                    <td className="small">
                      {a.provider}
                      {a.fallback ? <span className="warn-text"> (fallback)</span> : null}
                      <div className="dim small">{a.latencyMs != null ? `${a.latencyMs}ms` : 'instant'}</div>
                    </td>
                    <td>
                      {a.acted ? <Badge tone="green">paper entry</Badge> : <Badge tone="muted">audit only</Badge>}
                    </td>
                    <td className="small" style={{ maxWidth: 460 }} title={a.rationale}>
                      {a.rationale}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <div className="grid grid-2">
        <Panel
          title="Pending Paper Entries"
          actions={
            <Badge tone={pending.length ? 'amber' : 'muted'}>
              {pending.length} queued
              {pending.filter((p: any) => p.held).length ? ` · ${pending.filter((p: any) => p.held).length} held` : ''}
            </Badge>
          }
        >
          {pending.length === 0 ? (
            <Empty>No BUY approvals waiting for the next execution tick.</Empty>
          ) : (
            <div className="list">
              {pending.map((p: any) => {
                const secs = Math.max(0, Math.round((Number(p.expiresAt) - Date.now()) / 1000));
                return (
                  <div key={p.symbol} className="list-row">
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => setSelected(selected === p.symbol ? null : p.symbol)}
                    >
                      {p.symbol}
                    </button>
                    <Badge tone="green">BUY #{p.approvalId}</Badge>
                    {p.held ? <Badge tone="amber">HELD</Badge> : null}
                    <span className="mono small">{fmtNum(p.confidence, 1)} conf</span>
                    <span className="grow dim small" title={p.reason}>
                      {p.reason}
                    </span>
                    <span className="muted small">{p.provider}</span>
                    <span className="mono small warn-text">{secs}s left</span>
                  </div>
                );
              })}
            </div>
          )}
          <div className="small muted" style={{ marginTop: 8 }}>
            A BUY verdict from DeepSeek is queued here and filled by the paper engine on the following tick at the live paper price, subject
            to the desk risk checks (max {riskRules.maxOpenPositions ?? '—'} open, {riskRules.maxCorrelatedPositions ?? '—'} per category,{' '}
            {riskRules.maxTradesPerDay ?? '—'} trades/day). Entries blocked by a risk guard (daily trade cap, cooldowns, weekly kill
            switch) are shown as <strong>HELD</strong> with the guard reason and retry every tick until the guard clears or the plan
            expires - the risk profile is never bypassed.
          </div>
        </Panel>

        <Panel
          title="Desk Decision Ledger"
          actions={
            <>
              <span className="muted small">latest {decisions.length} events</span>
            </>
          }
        >
          {decisions.length === 0 ? (
            <Empty>No desk decisions recorded yet.</Empty>
          ) : (
            <div className="list">
              {decisions.map((d: any, i: number) => (
                <div key={`${d.ts}-${d.symbol}-${i}`} className="list-row">
                  <span className="mono dim small" style={{ minWidth: 48 }}>
                    {timeAgo(d.ts)}
                  </span>
                  <button
                    type="button"
                    className="chip-btn"
                    onClick={() => setSelected(selected === d.symbol ? null : d.symbol)}
                  >
                    {d.symbol}
                  </button>
                  {d.status ? <Badge tone={statusTone(d.status)}>{statusLabel(d.status)}</Badge> : null}
                  {d.action ? <Badge tone={ACTION_TONE[d.action] ?? 'muted'}>{d.action}</Badge> : null}
                  {d.confidence != null ? <span className="mono small">{fmtNum(d.confidence, 1)}</span> : null}
                  <span className="grow dim small" title={d.detail}>
                    {d.detail}
                  </span>
                  {d.approvalId ? <span className="dim small mono">#{d.approvalId}</span> : null}
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
