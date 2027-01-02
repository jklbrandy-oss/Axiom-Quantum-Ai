import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiPost, apiSend } from '../lib/api';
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
  ONCHAIN_SKIP: 'red', // on-chain risk FAIL (migrated coin)
  ONCHAIN_UNKNOWN_SKIP: 'amber', // on-chain risk UNKNOWN (fail-closed)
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

// On-chain risk (migrated coins): FAIL and UNKNOWN both block the entry.
const ONCHAIN_TONE: Record<string, string> = { PASS: 'green', FAIL: 'red', UNKNOWN: 'amber', NOT_APPLICABLE: 'muted' };
const ONCHAIN_CHECK_TONE: Record<string, string> = { PASS: 'green', FAIL: 'red', UNKNOWN: 'amber' };

const statusTone = (status: string) => STATUS_TONE[status] ?? 'muted';
const statusLabel = (status: string) => String(status || '').replace(/_/g, ' ');

export default function NewListingsPage() {
  const { data, error, refresh } = useApi<any>('/new-listings', 5000);
  const { data: manualData, refresh: refreshManual } = useApi<any>('/new-listings/manual', 15000);
  const { pulse } = useStream();
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pasteText, setPasteText] = useState('');
  const [pasteResult, setPasteResult] = useState<any | null>(null);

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

  // Paste migrated mints (Axiom.trade's "Migrated" column). The server resolves
  // each mint with DexScreener (mint -> pair) + Solana RPC and reports exactly
  // what it added, what stayed unresolved (with a reason) and what it rejected.
  const addMints = useCallback(async () => {
    setBusy('paste');
    setActionError(null);
    try {
      const out = await apiPost<any>('/new-listings/manual', { text: pasteText });
      setPasteResult(out);
      if ((out.added ?? []).length) setPasteText('');
      refresh();
      refreshManual();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Mint list request failed');
    } finally {
      setBusy(null);
    }
  }, [pasteText, refresh, refreshManual]);

  const removeMint = useCallback(
    async (mint: string) => {
      setBusy(mint);
      setActionError(null);
      try {
        await apiSend('DELETE', `/new-listings/manual/${mint}`);
        refresh();
        refreshManual();
      } catch (e) {
        setActionError(e instanceof Error ? e.message : 'Could not remove the mint');
      } finally {
        setBusy(null);
      }
    },
    [refresh, refreshManual]
  );

  const listings: any[] = data?.listings ?? [];
  const manual = manualData ?? {};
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
        {rules.riskPill?.maxRiskPill ?? 20}%) → on-chain risk for migrated coins (mint/freeze authority, Token-2022 fee, top-holder
        concentration, liquidity, buy+sell impact; FAIL = on-chain skip, UNKNOWN = fail-closed skip) → <strong>DeepSeek review</strong> (BUY / HOLD / SELL / NO_TRADE - the sole
        trade-analysis brain). Social momentum and smart-money flow are UNKNOWN (no verified feeds) and carry no weight.
        While DeepSeek is degraded the desk is FAIL-CLOSED: no entry is opened and the local heuristic verdict is advisory-only.
        Approved entries execute in the paper account only, with a{' '}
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
              hard skips: honeypot {stats.honeypotSkips ?? skipCounts.honeypot ?? 0} · risk-pill {stats.riskPillSkips ?? 0} · on-chain{' '}
              {stats.onChainSkips ?? 0} (+{stats.onChainUnknownSkips ?? 0} unknown) · DeepSeek degraded{' '}
              {ai.degraded ? 'YES (fail-closed)' : 'no'}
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
        title="Axiom.trade Migrated - paste mint addresses"
        actions={
          <>
            <Badge tone="cyan">mint → DexScreener pair</Badge>
            <Badge tone="green">automatic gate</Badge>
            <Badge tone="muted">
              {manual.count ?? 0}/{manual.max ?? 100} pasted
            </Badge>
            {(manual.pending ?? []).length ? <Badge tone="amber">{manual.pending.length} queued retry</Badge> : null}
          </>
        }
      >
        <div className="dim small" style={{ maxWidth: 980 }}>
          Axiom.trade has no usable migration API from this host (api.axiom.trade answers HTTP 425 on every path, axiom.trade/pulse 403
          to non-browser clients), so the <strong>Migrated</strong> mint list is the discovery channel: paste it here - or let the
          optional operator-side <span className="mono">tools/axiom-bridge</span> POST the same list - and every mint is resolved by
          DexScreener (mint → pair) + Solana RPC. Nothing is simulated: price, liquidity, volume and the listing age (pool creation =
          migration time, feeding the same 4h band) are real; sell tax, LP lock, blacklist and holder counts stay{' '}
          <strong>UNKNOWN</strong>. A mint that has no real, liquid pair <em>yet</em> (freshly migrated, still being indexed) is queued
          and retried automatically for {manual.pendingTtlMinutes ?? 15} minutes instead of being dropped. Entry is decided automatically
          by the on-chain risk gate (FAIL or UNKNOWN = skip) and the DeepSeek review - exactly like every other listing, with no approval
          step.
        </div>
        <textarea
          className="input"
          rows={4}
          value={pasteText}
          onChange={(e) => setPasteText(e.target.value)}
          placeholder={`Paste Solana mint addresses - one per line, a whole table column, or comma separated (up to ${manual.maxPerPaste ?? 100} per paste)`}
          style={{ width: '100%', fontFamily: 'monospace', marginTop: 8 }}
        />
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 8 }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy === 'paste' || !pasteText.trim()} onClick={() => void addMints()}>
            {busy === 'paste' ? 'Resolving...' : 'Add migrated coins'}
          </button>
          <span className="dim small">
            min pool liquidity ${fmtCompact(manual.minLiquidityUsd ?? 1000)} · nothing is added without a real, liquid Solana pair ·
            up to {manual.maxPerPaste ?? 100} mints per paste, {manual.max ?? 100} tracked
          </span>
        </div>
        {pasteResult ? (
          <div className="small" style={{ marginTop: 8 }}>
            <div>
              <Badge tone="green">added {pasteResult.added?.length ?? 0}</Badge>{' '}
              <Badge tone="amber">unresolved {pasteResult.unresolved?.length ?? 0}</Badge>{' '}
              <Badge tone="amber">queued {pasteResult.pending?.length ?? 0}</Badge>{' '}
              <Badge tone="muted">duplicates {pasteResult.duplicates?.length ?? 0}</Badge>{' '}
              <Badge tone="muted">rejected {pasteResult.rejected?.length ?? 0}</Badge>
            </div>
            {(pasteResult.added ?? []).map((a: any) => (
              <div key={a.mint} className="mono dim small">
                + {a.symbol} · {a.name} · {a.dexId ?? '?'} · ${fmtCompact(a.liquidityUsd ?? 0)} liq · migrated {fmtNum(a.ageMinutes ?? 0, 0)}m
                ago · {String(a.mint).slice(0, 6)}…{String(a.mint).slice(-4)}
              </div>
            ))}
            {(pasteResult.unresolved ?? []).map((u: any) => (
              <div key={u.mint} className="mono dim small">
                ! {String(u.mint).slice(0, 6)}…{String(u.mint).slice(-4)} - {u.reason}
              </div>
            ))}
            {(pasteResult.pending ?? []).map((p: any) => (
              <div key={p.mint} className="mono dim small">
                ~ {String(p.mint).slice(0, 6)}…{String(p.mint).slice(-4)} - queued, next try in {p.retryInSeconds ?? 15}s
              </div>
            ))}
            {(pasteResult.rejected ?? []).map((r: any, i: number) => (
              <div key={`${r.value}-${i}`} className="mono dim small">
                × {String(r.value ?? '').slice(0, 24)} - {r.reason}
              </div>
            ))}
          </div>
        ) : null}
        {(manual.pending ?? []).length ? (
          <div style={{ marginTop: 10 }}>
            <div className="small" style={{ marginBottom: 4 }}>
              <Badge tone="amber">pending retry {manual.pending.length}</Badge>{' '}
              <span className="dim small">
                pasted mints with no liquid pair yet - retried automatically, dropped after {manual.pendingTtlMinutes ?? 15}m
              </span>
            </div>
            {(manual.pending ?? []).map((p: any) => (
              <div key={p.mint} className="mono dim small" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span title={p.mint}>
                  ~ {String(p.mint).slice(0, 6)}…{String(p.mint).slice(-4)}
                </span>
                <span>
                  attempt {p.attempts ?? 0}/{p.maxAttempts ?? 6} · {p.expiresInMinutes ?? 0}m left
                </span>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy === p.mint} onClick={() => void removeMint(p.mint)}>
                  drop
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {(manual.listings ?? []).length ? (
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table className="data">
              <thead>
                <tr>
                  <th>Pasted coin</th>
                  <th>Mint</th>
                  <th>Venue</th>
                  <th className="right">Age (migration)</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {(manual.listings ?? []).map((m: any) => (
                  <tr key={m.mint}>
                    <td>
                      <div className="sym">{m.symbol}</div>
                      <div className="dim small">{m.name}</div>
                    </td>
                    <td className="mono small" title={m.mint}>
                      {String(m.mint).slice(0, 6)}…{String(m.mint).slice(-4)}
                    </td>
                    <td className="small">{m.dexId ?? 'n/a'}</td>
                    <td className="right mono small">{fmtNum(m.ageMinutes ?? 0, 0)}m</td>
                    <td className="right">
                      <button type="button" className="btn btn-ghost btn-sm" disabled={busy === m.mint} onClick={() => void removeMint(m.mint)}>
                        remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </Panel>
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
                  <th>On-chain</th>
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
                  const oc = row.onChain ?? {};
                  return (
                    <tr
                      key={row.symbol}
                      className={cx('row-click', selected === row.symbol && 'selected')}
                      onClick={() => setSelected(selected === row.symbol ? null : row.symbol)}
                    >
                      <td>
                        <div className="sym">
                          {row.symbol}
                          {row.spawned ? <small>new</small> : row.manual ? <small title="pasted migrated mint (real on-chain coin)">pasted</small> : null}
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
                          hp.partial ? (
                            // Pasted real-mint listing: no launch scanner covers it, so
                            // rules that cannot be measured are UNKNOWN (never "pass").
                            // The on-chain risk gate column decides.
                            <Badge tone="amber">
                              {hp.verifiedCount}/{hp.ruleCount} verified · {hp.unverified?.length ?? 0} UNKNOWN
                            </Badge>
                          ) : (
                            <Badge tone="green">
                              {hp.passedCount}/{hp.ruleCount} pass
                            </Badge>
                          )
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
                        {row.riskPill == null ? (
                          <>
                            n/a<div className="dim small">UNKNOWN (no pill model)</div>
                          </>
                        ) : (
                          <>
                            {fmtNum(row.riskPill, 0)}%<div className="dim small">{row.riskPillKey}</div>
                          </>
                        )}
                      </td>
                      <td>
                        <Badge tone={ONCHAIN_TONE[oc.state] ?? 'muted'}>{statusLabel(oc.state ?? 'UNKNOWN')}</Badge>
                        {oc.notApplicable ? (
                          <div className="dim small">simulated · no mint</div>
                        ) : (
                          <div className="dim small" title={oc.reason}>
                            {oc.riskScore != null ? `score ${fmtNum(oc.riskScore, 1)}/${oc.riskScoreCeiling ?? 40}` : 'score n/a'}
                            {oc.venue?.migrated ? ' · migrated' : ''}
                          </div>
                        )}
                      </td>
                      <td>
                        <Badge tone="muted">{sm.verdict ?? 'UNKNOWN'}</Badge>
                        <div className="dim small" title={sm.summary}>no verified feed</div>
                      </td>
                      <td>
                        <Badge tone="muted">UNKNOWN</Badge>
                        <div className="dim small" title={soc.summary}>no verified feed</div>
                      </td>
                      <td>
                        {aiRow ? (
                          <>
                            <Badge tone={ACTION_TONE[aiRow.action] ?? 'muted'}>{aiRow.action}</Badge>
                            <div className="dim small">
                              {fmtNum(aiRow.confidence ?? 0, 1)} conf · {aiRow.provider}
                            </div>
                            {aiRow.degraded ? (
                              <div className="warn-text small">degraded ({aiRow.degradeReason ?? 'UNKNOWN'}) · advisory only</div>
                            ) : null}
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
                  <Badge tone={ONCHAIN_TONE[detail.onChain?.state] ?? 'muted'}>
                    On-chain {statusLabel(detail.onChain?.state ?? 'UNKNOWN')}
                  </Badge>
                  <Badge tone="muted">Smart money {detail.smartMoney?.verdict ?? 'UNKNOWN'}</Badge>
                  <Badge tone="muted">Social UNKNOWN</Badge>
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
            actions={
              <Badge tone={ai.degraded ? 'amber' : ai.configured ? 'green' : 'amber'}>
                {ai.degraded ? `degraded (${ai.degradeReason ?? 'UNKNOWN'}) - fail-closed` : ai.mode === 'live' ? 'live API' : 'not configured'}
              </Badge>
            }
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
          <Panel
            title={`On-chain Risk (migrated coins) - ${selected}`}
            actions={
              <>
                <Badge tone={ONCHAIN_TONE[detail?.onChain?.state] ?? 'muted'}>{statusLabel(detail?.onChain?.state ?? 'UNKNOWN')}</Badge>
                <span className="muted small">{detail?.onChain?.source ?? 'solana-rpc'}</span>
              </>
            }
          >
            {!detail ? (
              <Empty>Loading on-chain risk…</Empty>
            ) : !detail.onChain || detail.onChain.notApplicable ? (
              <div className="small muted">{detail.onChain?.reason ?? 'No on-chain data for this listing.'}</div>
            ) : (
              <div className="stack-sm">
                <div className="rowline">
                  <Badge tone="cyan">{detail.onChain.venue?.label ?? 'venue approx'}</Badge>
                  <Badge tone="amber">{detail.onChain.pumpMint?.label ?? 'mint approx'}</Badge>
                  <Badge tone={detail.onChain.blocking ? 'red' : 'green'}>
                    score {detail.onChain.riskScore != null ? `${fmtNum(detail.onChain.riskScore, 1)}/${detail.onChain.riskScoreCeiling ?? 40}` : 'n/a'}
                  </Badge>
                  <span className="mono dim small" title={detail.onChain.mint ?? ''}>
                    {detail.onChain.mint ? `${String(detail.onChain.mint).slice(0, 6)}…${String(detail.onChain.mint).slice(-4)}` : 'mint n/a'}
                  </span>
                </div>
                <div className="list">
                  {(detail.onChain.checks ?? []).map((c: any) => (
                    <div key={c.id} className="list-row">
                      <Badge tone={ONCHAIN_CHECK_TONE[c.status] ?? 'muted'}>{c.status}</Badge>
                      <span className="grow">
                        <div className="small">
                          {c.label ?? c.id}
                          {c.kind === 'advisory' ? ' · advisory' : ''}
                          {c.approx ? ' · approx' : ''}
                        </div>
                        <div className="dim small">{c.detail}</div>
                      </span>
                      <span className="mono dim small">{c.weight ? `${c.weight}w` : '—'}</span>
                    </div>
                  ))}
                </div>
                {detail.onChain.impact ? (
                  <div className="small">
                    <span className="muted">Buy/sell simulation (approx, clip {fmtNum(detail.onChain.impact.notionalUsd, 0)} USD):</span> buy{' '}
                    {fmtNum(detail.onChain.impact.buyImpactPct, 2)}% · sell {fmtNum(detail.onChain.impact.sellImpactPct, 2)}% · round trip{' '}
                    {fmtNum(detail.onChain.impact.roundTripPct, 2)}%
                  </div>
                ) : null}
                {detail.onChain.concentration ? (
                  <div className="small">
                    <span className="muted">Concentration (approx LP-vault exclusion):</span> top1 {fmtNum(detail.onChain.concentration.top1Pct, 1)}% · top5{' '}
                    {fmtNum(detail.onChain.concentration.top5Pct, 1)}% · top10 {fmtNum(detail.onChain.concentration.top10Pct, 1)}%
                  </div>
                ) : null}
                <div className="small muted">
                  LP lock/burn: UNKNOWN (no locker registry) - non-blocking. Creator wallet: UNKNOWN (no deployer feed) - advisory only. The venue and
                  pump-mint labels are heuristics and the impact is a pool-depth model: only the mint account and the largest-account list are real
                  JSON-RPC reads. FAIL and UNKNOWN both block a desk entry.
                </div>
                {detail.onChain.reason ? (
                  <div className={cx('small', detail.onChain.blocking ? 'warn-text' : 'muted')}>{detail.onChain.reason}</div>
                ) : null}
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
              <Badge tone="amber">SIMULATED · display only</Badge>
              <span className="muted small">not used in any decision</span>
            </>
          }
        >
          {smartBoard.length === 0 ? (
            <Empty>No simulated smart-money activity modelled yet.</Empty>
          ) : (
            <div className="list">
              {smartBoard.map((s: any) => (
                <div key={s.symbol} className="list-row">
                  <span className="sym grow">
                    {s.symbol}
                    <small>{s.category}</small>
                  </span>
                  <Badge tone="muted">UNKNOWN</Badge>
                  <span className="dim small mono" style={{ minWidth: 90, textAlign: 'right' }} title="simulated ledger value">
                    sim {fmtCompact(s.netUsd)}
                  </span>
                  <span className="dim small mono" style={{ minWidth: 64, textAlign: 'right' }}>
                    {s.walletsAccumulating}▲ / {s.walletsDistributing}▼
                  </span>
                  <span className="muted small" style={{ minWidth: 40, textAlign: 'right' }}>
                    0%
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="small muted" style={{ marginTop: 8 }}>
            The ledger above is SIMULATED ({fmtCompact(cohort.grossTrackedUsd ?? 0)} across {cohort.listingsTracked ?? 0} listings) and exists
            for display only. Decision-grade smart-money flow is UNKNOWN - no verified wallet feed is connected, so it never skips and never
            boosts a trade; confidence is 0%.
          </div>
        </Panel>

        <Panel
          title="Social Signal Monitor"
          actions={
            <>
              <Badge tone="muted">UNKNOWN · no verified feed</Badge>
              <span className="muted small">refresh 5s · polled on desk tick</span>
            </>
          }
        >
          {socialBoard.length === 0 ? (
            <Empty>No social profiles on file.</Empty>
          ) : (
            <div className="list">
              {socialBoard.map((s: any) => (
                <div key={s.symbol} className="list-row">
                  <span className="sym grow">
                    {s.symbol}
                    <small>{s.category}</small>
                  </span>
                  <Badge tone={s.verified ? 'cyan' : 'muted'}>{s.verified ? 'verified profile' : 'profile on file'}</Badge>
                  <span className="dim small" style={{ minWidth: 112, textAlign: 'right' }}>
                    {fmtCompact(s.followers)} fol · {fmtNum(s.engagementRate, 1)}%
                  </span>
                  <span className="muted small" style={{ minWidth: 130, textAlign: 'right' }} title="mentions/h, velocity and sentiment are NOT simulated">
                    mentions UNKNOWN
                  </span>
                  <Badge tone="muted">0%</Badge>
                </div>
              ))}
            </div>
          )}
          <div className="small muted" style={{ marginTop: 8 }}>
            No verified social feed is connected: mentions/h, mention velocity and sentiment are UNKNOWN and are never simulated.
            Only the static profile facts above are shown - the social bonus is always 0% and carries no weight in any decision.
          </div>
        </Panel>
      </div>
      <Panel
        title="DeepSeek Approval Feed"
        actions={
          <>
            <Badge tone={ai.degraded ? 'amber' : ai.configured ? 'green' : 'amber'}>
              {ai.degraded ? `degraded (${ai.degradeReason ?? 'UNKNOWN'}) - fail-closed` : `${ai.model} (live)`}
            </Badge>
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
                      {a.degraded ? <div className="warn-text">degraded: {a.degradeReason ?? 'UNKNOWN'} · advisory only</div> : null}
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
