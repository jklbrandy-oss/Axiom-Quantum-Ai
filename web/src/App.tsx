import { NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { StreamProvider, useStream } from './lib/stream';
import { useApi, useNow } from './lib/hooks';
import { cx, fmtTime, regimeLabel } from './lib/format';
import { Badge } from './components/Ui';
import OverviewPage from './pages/Overview';
import NewListingsPage from './pages/NewListings';
import ScannerPage from './pages/Scanner';
import SignalsPage from './pages/Signals';
import PaperPage from './pages/Paper';
import StrategiesPage from './pages/Strategies';
import RiskPage from './pages/Risk';
import WhalesPage from './pages/Whales';
import BacktestPage from './pages/Backtest';
import SettingsPage from './pages/Settings';

const NAV = [
  { to: '/', label: 'Overview', glyph: '◈', end: true },
  { to: '/new-listings', label: 'New Listings', glyph: '✦' },
  { to: '/scanner', label: 'Token Scanner', glyph: '◎' },
  { to: '/signals', label: 'Signals', glyph: '⚡' },
  { to: '/paper', label: 'Paper Trading', glyph: '▤' },
  { to: '/strategies', label: 'Strategies', glyph: '⚙' },
  { to: '/risk', label: 'Risk', glyph: '◮' },
  { to: '/whales', label: 'Whales', glyph: '≈' },
  { to: '/backtest', label: 'Backtest', glyph: '⏱' },
  { to: '/settings', label: 'Settings', glyph: '⌘' },
];

function titleFor(pathname: string): { title: string; sub: string } {
  switch (pathname) {
    case '/new-listings':
      return { title: 'New Listings', sub: '~4h entry band (3h55m-4h05m), honeypot gates, smart money, social and DeepSeek approvals' };
    case '/scanner':
      return { title: 'Token Scanner', sub: 'Quant scoring across the tracked universe' };
    case '/signals':
      return { title: 'Signals', sub: 'Strategy votes, confidence and decision log' };
    case '/paper':
      return { title: 'Paper Trading', sub: 'Simulated account, orders and manual execution' };
    case '/strategies':
      return { title: 'Strategies', sub: 'Enable, weight and tune the strategy stack' };
    case '/risk':
      return { title: 'Risk Desk', sub: 'Exposure, limits, stops and daily loss guard' };
    case '/whales':
      return { title: 'Whale Tracker', sub: 'Simulated smart-money wallets and net flows' };
    case '/backtest':
      return { title: 'Backtest Lab', sub: 'Replay the strategy stack over simulated history' };
    case '/settings':
      return { title: 'Settings', sub: 'Engine, scanner, AI and safety posture' };
    default:
      return { title: 'Overview', sub: 'Live command center - paper trading only' };
  }
}

function Shell() {
  const { data } = useApi<any>('/overview', 6000);
  const { connected, tick } = useStream();
  const now = useNow(1000);
  const pathname = useLocation().pathname;
  const head = titleFor(pathname);
  const engine = data?.engine;
  const running = Boolean(engine?.running);
  const regime = data?.regime;
  // Active market-data feeds (e.g. ['solana-rpc','dexscreener']) and live feed
  // counts, reported by the provider status. Falls back to the legacy label
  // when the backend does not expose the new fields.
  const app = data?.app;
  const marketData = app?.marketData ?? engine?.marketData ?? {};
  const sources: string[] = app?.dataSourceSources ?? engine?.dataSourceSources ?? [];
  const feedLabel = sources.length
    ? sources.join(' + ')
    : app?.dataSource === 'dexscreener'
      ? 'dexscreener'
      : app?.dataSource ?? 'simulated';
  const rpc = marketData?.rpc ?? null;
  const feedCounts = `${marketData?.universeResolved ?? 0}/${marketData?.universeTotal ?? 0} tokens · ${marketData?.listingsResolved ?? 0} listing pairs`;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            AXIOM <span>QUANTUM</span> AI
          </div>
          <div className="brand-sub">Trading Intelligence</div>
        </div>
        <nav className="nav">
          <div className="nav-label">Terminal</div>
          {NAV.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => cx('nav-item', isActive && 'active')}>
              <span className="nav-glyph">{item.glyph}</span>
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="row spread">
            <span>Feed</span>
            <span className={cx('row', connected ? 'pos' : 'neg')}>
              <span className={cx('dot', connected && 'dot-live')} />
              {connected ? 'Live' : 'Offline'}
            </span>
          </div>
          <div className="row spread">
            <span>Ticks</span>
            <span className="mono">{engine?.tickCount ?? 0}</span>
          </div>
          <div className="mono dim">
            v{data?.app?.version ?? '0.1.0'} · {feedLabel} data
          </div>
          <div className="mono dim">
            live feed: {feedCounts}
            {rpc?.live && rpc?.slot ? ` · rpc slot ${rpc.slot}` : ''}
          </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div>
            <div className="topbar-title">{head.title}</div>
            <div className="topbar-sub">{head.sub}</div>
          </div>
          <div className="topbar-right">
            <Badge tone="cyan">Paper Only</Badge>
            <Badge tone={running ? 'green' : 'muted'} dot={running}>
              {running ? 'Engine Live' : 'Engine Paused'}
            </Badge>
            {regime ? (
              <Badge tone="purple">
                {regimeLabel(regime.code)} {typeof regime.confidence === 'number' ? `${Math.round(regime.confidence <= 1 ? regime.confidence * 100 : regime.confidence)}%` : ''}
              </Badge>
            ) : null}
            {data ? (
              <Badge tone={rpc?.live || (app?.dataSource === 'dexscreener' && marketData?.live) ? 'green' : 'amber'}>
                Feed: {feedLabel}
              </Badge>
            ) : null}
            {tick ? <Badge tone="muted">Tick #{tick.tick}</Badge> : null}
            <span className="mono muted small">{fmtTime(now)}</span>
          </div>
        </header>

        <main className="content">
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/new-listings" element={<NewListingsPage />} />
            <Route path="/scanner" element={<ScannerPage />} />
            <Route path="/signals" element={<SignalsPage />} />
            <Route path="/paper" element={<PaperPage />} />
            <Route path="/strategies" element={<StrategiesPage />} />
            <Route path="/risk" element={<RiskPage />} />
            <Route path="/whales" element={<WhalesPage />} />
            <Route path="/backtest" element={<BacktestPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route
              path="*"
              element={
                <div className="panel">
                  <div className="panel-title">Not found</div>
                  <div className="empty">This screen does not exist. Use the sidebar to navigate.</div>
                </div>
              }
            />
          </Routes>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <StreamProvider>
      <Shell />
    </StreamProvider>
  );
}
