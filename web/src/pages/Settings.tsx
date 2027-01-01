import { useEffect, useState } from 'react';
import { apiPatch } from '../lib/api';
import { useApi } from '../lib/hooks';
import { timeAgo } from '../lib/format';
import { Badge, Empty, ErrorBox, Notice, Panel, Stat } from '../components/Ui';

type Draft = Record<string, any>;

type FieldDef = {
  path: string;
  label: string;
  kind: 'toggle' | 'number' | 'select';
  step?: number;
  hint?: string;
  options?: string[];
};

const FIELDS: FieldDef[] = [
  { path: 'autoTrade', label: 'Auto Trade', kind: 'toggle', hint: 'Engine executes qualified signals on the paper account' },
  { path: 'ai.provider', label: 'AI Analyst Provider', kind: 'select', options: ['deepseek', 'heuristic'], hint: 'deepseek = DeepSeek analyst (confirm-or-veto + insights) with local fallback when the key is missing · heuristic = deterministic local analyst, no external calls · an AXIOM_AI_PROVIDER set in the deploy environment overrides this on every restart' },
  { path: 'ai.autoInsights', label: 'Auto Insights', kind: 'toggle', hint: 'Generate analyst notes on every tick (DeepSeek when active, local heuristic otherwise)' },
  { path: 'engine.buyThreshold', label: 'Buy Threshold', kind: 'number', step: 0.05, hint: 'Composite score at or above → BUY bias' },
  { path: 'engine.sellThreshold', label: 'Sell Threshold', kind: 'number', step: 0.05, hint: 'Composite score at or below → SELL bias' },
  { path: 'engine.minConfidence', label: 'Min Confidence', kind: 'number', step: 1, hint: 'Below this the signal is HOLD' },
  { path: 'engine.autoTradeMinConfidence', label: 'Auto-Trade Min Confidence', kind: 'number', step: 1, hint: 'Confidence required for automatic paper execution' },
  { path: 'engine.dataSource', label: 'Market Data Provider', kind: 'select', options: ['dexscreener', 'simulated'], hint: 'dexscreener = keyless live prices/liquidity/volume · simulated = offline feed' },
  { path: 'engine.newListingsOnly', label: 'New-Listing Only', kind: 'toggle', hint: 'Block main-engine entries outside the ~4h new-listing age band (3h55m-4h05m) - the desk is the only entry path' },
  { path: 'scanner.minQuantScore', label: 'Min Quant Score', kind: 'number', step: 1, hint: 'Scanner gate for QUALIFIED status' },
  { path: 'scanner.maxRiskLevel', label: 'Max Risk Level', kind: 'select', options: ['LOW', 'MEDIUM', 'HIGH', 'EXTREME'], hint: 'Tokens riskier than this stay in WATCH' },
  { path: 'desk.windowHours', label: 'New-Listing Entry Age (hours)', kind: 'number', step: 0.5, hint: 'Entry-band CENTRE: desk entries only fire when a listing is ~this old' },
  { path: 'desk.entryAgeToleranceMinutes', label: 'Entry Band Half-Width (minutes)', kind: 'number', step: 1, hint: 'Band = centre ± this (4h ± 5m = 3h55m-4h05m)' },
];

const getPath = (obj: any, path: string): any => path.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), obj);

function snapOf(settings: any): Draft {
  const out: Draft = {};
  for (const f of FIELDS) {
    const v = getPath(settings, f.path);
    out[f.path] = f.kind === 'toggle' ? Boolean(v) : String(v ?? '');
  }
  return out;
}

const sigOf = (d: Draft) => FIELDS.map((f) => `${f.path}=${String(d[f.path])}`).join('|');

function SettingsForm({ settings, onSaved }: { settings: any; onSaved: () => void }) {
  const [form, setForm] = useState<{ baseline: Draft; draft: Draft }>(() => {
    const s = snapOf(settings);
    return { baseline: s, draft: s };
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setForm((prev) => {
      const next = snapOf(settings);
      const untouched = sigOf(prev.draft) === sigOf(prev.baseline);
      return { baseline: next, draft: untouched ? next : prev.draft };
    });
  }, [settings]);

  const dirty = sigOf(form.draft) !== sigOf(form.baseline);

  function setField(path: string, value: any) {
    setForm((prev) => ({ ...prev, draft: { ...prev.draft, [path]: value } }));
  }

  async function save() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const body: Record<string, any> = {};
      for (const f of FIELDS) {
        const raw = form.draft[f.path];
        let val: any = raw;
        if (f.kind === 'number') {
          const n = Number(raw);
          if (!Number.isFinite(n)) continue;
          val = n;
        }
        const parts = f.path.split('.');
        let cur: Record<string, any> = body;
        for (let i = 0; i < parts.length - 1; i++) {
          if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = val;
      }
      const res = await apiPatch<any>('/settings', body);
      setMsg(`Saved: ${(res?.updated ?? []).join(', ') || 'no changes'}`);
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack-sm">
      {FIELDS.map((f) => (
        <div key={f.path} className="row spread" style={{ gap: 16 }}>
          <div style={{ minWidth: 0 }}>
            <div className="small">{f.label}</div>
            {f.hint ? <div className="dim small">{f.hint}</div> : null}
          </div>
          <div style={{ flex: '0 0 170px' }}>
            {f.kind === 'toggle' ? (
              <label className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                <input
                  type="checkbox"
                  checked={Boolean(form.draft[f.path])}
                  onChange={(e) => setField(f.path, e.target.checked)}
                />
                <span className="mono small">{form.draft[f.path] ? 'ON' : 'OFF'}</span>
              </label>
            ) : f.kind === 'select' ? (
              <select className="select" value={String(form.draft[f.path] ?? '')} onChange={(e) => setField(f.path, e.target.value)}>
                {(f.options ?? []).map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="input mono"
                type="number"
                step={f.step ?? 'any'}
                value={String(form.draft[f.path] ?? '')}
                onChange={(e) => setField(f.path, e.target.value)}
              />
            )}
          </div>
        </div>
      ))}
      {err ? <ErrorBox message={err} /> : null}
      {msg ? <Notice>{msg}</Notice> : null}
      <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || !dirty} onClick={() => void save()}>
          {busy ? 'Saving…' : dirty ? 'Save Settings' : 'Saved'}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy || !dirty}
          onClick={() => setForm((prev) => ({ ...prev, draft: prev.baseline }))}
        >
          Revert
        </button>
      </div>
    </div>
  );
}
export default function SettingsPage() {
  const { data, error, refresh } = useApi<any>('/settings', 10000);
  const { data: provData, error: provError } = useApi<any>('/providers', 30000);
  const { data: manifest, error: manifestError } = useApi<any>('/agent/manifest', 60000);
  const { data: auditData, error: auditError } = useApi<any>('/agent/audit', 10000);

  const settings = data?.settings ?? {};
  const safety = data?.safety ?? {};
  const intelligence = data?.intelligence ?? {};
  const analyst = data?.analyst ?? {};
  const analystCache = analyst.cache ?? {};
  const analystBudget = analyst.budget ?? {};
  const providers: any[] = provData?.providers ?? [];
  const actions: any[] = manifest?.actions ?? [];
  const endpoints: any[] = manifest?.endpoints ?? [];
  const audit: any[] = auditData?.audit ?? [];

  return (
    <div className="stack">
      <ErrorBox message={error || provError || manifestError || auditError} />

      {safety.note ? <Notice>{safety.note}</Notice> : null}

      <div className="grid grid-4">
        <Stat
          label="Trading Mode"
          value="PAPER"
          sub={<span>Locked · live supported: {String(Boolean(safety.liveTradingSupported))}</span>}
        />
        <Stat
          label="Auto Trade"
          value={settings.autoTrade ? 'ON' : 'OFF'}
          tone={settings.autoTrade ? 'pos' : 'muted'}
          sub={<span>Min confidence {settings.engine?.autoTradeMinConfidence ?? '—'}</span>}
        />
        <Stat
          label="AI Intelligence"
          value={intelligence.provider ?? '—'}
          sub={<span>{intelligence.model ?? '—'} · {intelligence.mode ?? '—'}</span>}
        />
        <Stat
          label="Agent Actions"
          value={actions.length}
          sub={<span>{audit.length} audit entries recorded</span>}
        />
      </div>

      <div className="grid grid-2">
        <Panel title="Runtime Settings" actions={<Badge tone="cyan">PATCH /api/settings</Badge>}>
          <SettingsForm settings={settings} onSaved={refresh} />
        </Panel>

        <div className="stack">
          <Panel title="Safety Posture" actions={<Badge tone="cyan">paper only</Badge>}>
            <dl className="kv">
              <dt>Paper only</dt>
              <dd className="mono">{String(Boolean(safety.paperOnly))}</dd>
              <dt>Live trading supported</dt>
              <dd className="mono">{String(Boolean(safety.liveTradingSupported))}</dd>
              <dt>Allow live trading</dt>
              <dd className="mono">{String(Boolean(safety.allowLiveTrading))}</dd>
              <dt>Trading mode setting</dt>
              <dd className="mono">{settings.tradingMode ?? 'paper'}</dd>
            </dl>
            <div className="dim small" style={{ marginTop: 8 }}>
              Attempting to PATCH <span className="mono">tradingMode</span> to anything other than paper is rejected with 403
              LIVE_TRADING_DISABLED.
            </div>
          </Panel>
          <Panel title="Intelligence Engine" actions={<Badge tone={intelligence.externalConfigured ? 'green' : 'muted'}>{intelligence.externalConfigured ? 'external' : 'local'}</Badge>}>
            <dl className="kv">
              <dt>Provider</dt>
              <dd className="mono">{intelligence.provider ?? '—'}</dd>
              <dt>Requested</dt>
              <dd className="mono">{intelligence.requestedProvider ?? '—'}</dd>
              <dt>Requested source</dt>
              <dd className="mono">{intelligence.providerSource ?? 'settings'}</dd>
              <dt>Model</dt>
              <dd className="mono">{intelligence.model ?? '—'}</dd>
              <dt>Mode</dt>
              <dd className="mono">{intelligence.mode ?? '—'}</dd>
              <dt>Confirm / Veto</dt>
              <dd className="mono">{analystCache.confirmations ?? 0} / {analystCache.vetoes ?? 0}</dd>
              <dt>Calls last minute</dt>
              <dd className="mono">{analystBudget.callsLastMinute ?? 0} / {analystBudget.maxCallsPerMinute ?? '—'}</dd>
              <dt>Last verdict</dt>
              <dd className="mono">{analystCache.lastVerdictAt ? timeAgo(analystCache.lastVerdictAt) : '—'}</dd>
              <dt>Last error</dt>
              <dd className="mono">{analystCache.lastError ? `${analystCache.lastErrorCode ?? 'ERROR'} · ${analystCache.lastError}` : '—'}</dd>
            </dl>
            {intelligence.providerSource === 'env' ? (
              <div className="dim small" style={{ marginTop: 8 }}>
                AXIOM_AI_PROVIDER is set in the deployment environment, so {intelligence.requestedProvider ?? 'the env provider'} is
                re-applied on every restart. Change the env var to pin a different provider permanently.
              </div>
            ) : null}
            {intelligence.note ? <div className="dim small" style={{ marginTop: 8 }}>{intelligence.note}</div> : null}
            {intelligence.fallback && intelligence.fallbackReason ? (
              <div className="dim small" style={{ marginTop: 4 }}>Fallback reason: {intelligence.fallbackReason}</div>
            ) : null}
            <div className="dim small" style={{ marginTop: 8 }}>
              The analyst only confirms or vetoes engine entries (paper-only) and never blocks stops, trailing exits or the take-profit ladder.
            </div>
          </Panel>
        </div>
      </div>

      <Panel title="Provider Registry" actions={<span className="muted small">{providers.length} adapters · credentials from env only</span>}>
        {providers.length === 0 ? (
          <Empty>No providers registered.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Category</th>
                  <th>Status</th>
                  <th>Env Keys</th>
                  <th className="right">Updated</th>
                </tr>
              </thead>
              <tbody>
                {providers.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <div className="sym">{p.name}</div>
                      <div className="dim small">{p.description}</div>
                    </td>
                    <td><Badge tone="muted">{p.category}</Badge></td>
                    <td>
                      <Badge tone={p.enabled ? 'green' : 'amber'}>{p.status}</Badge>
                    </td>
                    <td>
                      <div className="pill-list">
                        {(p.envKeys ?? []).map((k: string) => (
                          <span key={k} className="badge badge-muted mono">{k}</span>
                        ))}
                      </div>
                    </td>
                    <td className="right muted small">{timeAgo(p.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {provData?.credentialsPolicy ? <div className="dim small" style={{ marginTop: 8 }}>{provData.credentialsPolicy}</div> : null}
      </Panel>
      <div className="grid grid-2">
        <Panel
          title="Agent Gateway"
          actions={<Badge tone={manifest?.paperOnly ? 'cyan' : 'amber'}>v{manifest?.version ?? '0.1.0'}</Badge>}
        >
          <div className="stack-sm">
            <div className="small">{manifest?.description ?? 'Manifest not loaded.'}</div>
            {manifest?.policy?.note ? <div className="dim small">{manifest.policy.note}</div> : null}
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Action</th>
                    <th>Description</th>
                    <th>Params</th>
                  </tr>
                </thead>
                <tbody>
                  {actions.map((a) => (
                    <tr key={a.id}>
                      <td className="mono small">{a.id}</td>
                      <td className="small">{a.description}</td>
                      <td className="mono dim small">
                        {Object.keys(a.params ?? {}).length === 0
                          ? '—'
                          : Object.entries(a.params)
                              .map(([k, v]) => `${k}: ${String(v)}`)
                              .join(' · ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </Panel>

        <Panel title="API Surface" actions={<Badge tone="muted">{endpoints.length} endpoints</Badge>}>
          <div className="list">
            {endpoints.map((e) => (
              <div key={`${e.method}-${e.path}`} className="list-row">
                <div className="row" style={{ gap: 8, minWidth: 0 }}>
                  <Badge tone={e.method === 'GET' ? 'cyan' : 'amber'}>{e.method}</Badge>
                  <span className="mono small">{e.path}</span>
                </div>
                <span className="dim small" style={{ textAlign: 'right' }}>{e.description}</span>
              </div>
            ))}
          </div>
          <div className="dim small" style={{ marginTop: 8 }}>
            Event stream: <span className="mono">{manifest?.events?.stream ?? '/api/stream'}</span> · types{' '}
            <span className="mono">{(manifest?.events?.types ?? []).join(', ')}</span>
          </div>
        </Panel>
      </div>
      <Panel title="Agent Audit Log" actions={<span className="muted small">{audit.length} most recent actions</span>}>
        {audit.length === 0 ? (
          <Empty>No agent actions recorded. POST /api/agent/act with a whitelisted action to see entries here.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th className="right">#</th>
                  <th>Time</th>
                  <th>Action</th>
                  <th>Actor</th>
                  <th>Params</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {audit.map((a) => (
                  <tr key={a.id}>
                    <td className="right mono muted">{a.id}</td>
                    <td className="mono small muted" title={new Date(a.ts).toISOString()}>
                      {timeAgo(a.ts)}
                    </td>
                    <td className="mono small">{a.action}</td>
                    <td className="small">{a.actor}</td>
                    <td className="mono dim small" style={{ maxWidth: 220, wordBreak: 'break-all' }}>
                      {JSON.stringify(a.params ?? {})}
                    </td>
                    <td className="mono small" style={{ maxWidth: 320, wordBreak: 'break-all' }}>
                      {a.result?.error ? <span className="neg">{String(a.result.error)}</span> : JSON.stringify(a.result ?? {})}
                    </td>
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
