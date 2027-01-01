// Database migrations. Each entry runs once, in order, inside a transaction.
export const migrations = [
  {
    version: 1,
    name: 'foundation',
    sql: `
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS strategies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        weight REAL NOT NULL DEFAULT 1,
        params TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tokens (
        symbol TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        chain TEXT NOT NULL,
        category TEXT NOT NULL,
        mint TEXT NOT NULL,
        data_source TEXT NOT NULL DEFAULT 'simulated',
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS market_bars (
        symbol TEXT NOT NULL,
        ts INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        PRIMARY KEY (symbol, ts)
      );

      CREATE TABLE IF NOT EXISTS token_scans (
        symbol TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        price REAL NOT NULL,
        change_1h REAL NOT NULL DEFAULT 0,
        change_24h REAL NOT NULL DEFAULT 0,
        volume_24h REAL NOT NULL DEFAULT 0,
        liquidity REAL NOT NULL DEFAULT 0,
        market_cap REAL NOT NULL DEFAULT 0,
        volatility REAL NOT NULL DEFAULT 0,
        rsi REAL,
        trend TEXT,
        liquidity_score REAL NOT NULL DEFAULT 0,
        momentum_score REAL NOT NULL DEFAULT 0,
        volatility_score REAL NOT NULL DEFAULT 0,
        whale_score REAL NOT NULL DEFAULT 0,
        quant_score REAL NOT NULL DEFAULT 0,
        risk_level TEXT NOT NULL DEFAULT 'MEDIUM',
        status TEXT NOT NULL DEFAULT 'WATCH',
        data TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        decision TEXT NOT NULL,
        direction INTEGER NOT NULL DEFAULT 0,
        confidence REAL NOT NULL DEFAULT 0,
        score REAL NOT NULL DEFAULT 0,
        price REAL NOT NULL,
        regime TEXT,
        votes TEXT NOT NULL DEFAULT '[]',
        reasons TEXT NOT NULL DEFAULT '[]',
        acted INTEGER NOT NULL DEFAULT 0,
        action_note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_signals_ts ON signals (ts DESC);

      CREATE TABLE IF NOT EXISTS whale_wallets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        address TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'whale',
        balance_usd REAL NOT NULL DEFAULT 0,
        pnl_30d_pct REAL NOT NULL DEFAULT 0,
        win_rate REAL NOT NULL DEFAULT 0,
        tags TEXT NOT NULL DEFAULT '[]',
        last_active_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS whale_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        wallet_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        amount_token REAL NOT NULL,
        tx_ref TEXT NOT NULL,
        FOREIGN KEY (wallet_id) REFERENCES whale_wallets (id)
      );
      CREATE INDEX IF NOT EXISTS idx_whale_tx_ts ON whale_transactions (ts DESC);

      CREATE TABLE IF NOT EXISTS paper_account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        starting_balance REAL NOT NULL,
        cash REAL NOT NULL,
        realized_pnl REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS paper_positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL DEFAULT 'LONG',
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        stop_loss REAL,
        take_profit REAL,
        peak_price REAL,
        strategy TEXT,
        confidence REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'OPEN',
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        exit_price REAL,
        exit_reason TEXT,
        pnl REAL,
        pnl_pct REAL,
        entry_fee REAL NOT NULL DEFAULT 0,
        exit_fee REAL NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'auto'
      );
      CREATE INDEX IF NOT EXISTS idx_positions_status ON paper_positions (status);

      CREATE TABLE IF NOT EXISTS paper_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        order_type TEXT NOT NULL DEFAULT 'MARKET',
        qty REAL NOT NULL,
        price REAL NOT NULL,
        notional REAL NOT NULL,
        fee REAL NOT NULL DEFAULT 0,
        slippage REAL NOT NULL DEFAULT 0,
        position_id INTEGER,
        status TEXT NOT NULL DEFAULT 'FILLED',
        source TEXT NOT NULL DEFAULT 'auto',
        note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_orders_ts ON paper_orders (ts DESC);

      CREATE TABLE IF NOT EXISTS equity_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        equity REAL NOT NULL,
        cash REAL NOT NULL,
        positions_value REAL NOT NULL,
        open_positions INTEGER NOT NULL DEFAULT 0,
        drawdown_pct REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_equity_ts ON equity_history (ts DESC);

      CREATE TABLE IF NOT EXISTS ai_insights (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        confidence REAL NOT NULL DEFAULT 0.5,
        symbol TEXT,
        meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_insights_ts ON ai_insights (ts DESC);

      CREATE TABLE IF NOT EXISTS backtests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'COMPLETED',
        config TEXT NOT NULL,
        results TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'not_configured',
        enabled INTEGER NOT NULL DEFAULT 0,
        env_keys TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL DEFAULT 'info',
        category TEXT NOT NULL DEFAULT 'system',
        message TEXT NOT NULL,
        meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts DESC);

      CREATE TABLE IF NOT EXISTS agent_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'agent',
        params TEXT NOT NULL DEFAULT '{}',
        result TEXT NOT NULL DEFAULT '{}'
      );
    `,
  },
  {
    version: 2,
    name: 'new_listing_desk',
    sql: `
      CREATE TABLE IF NOT EXISTS deepseek_approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        action TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0,
        provider TEXT NOT NULL DEFAULT 'heuristic',
        model TEXT NOT NULL DEFAULT '',
        rationale TEXT NOT NULL DEFAULT '',
        checks TEXT NOT NULL DEFAULT '[]',
        context TEXT NOT NULL DEFAULT '{}',
        latency_ms INTEGER NOT NULL DEFAULT 0,
        fallback INTEGER NOT NULL DEFAULT 0,
        acted INTEGER NOT NULL DEFAULT 0,
        position_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_ts ON deepseek_approvals (ts DESC);
      CREATE INDEX IF NOT EXISTS idx_approvals_symbol ON deepseek_approvals (symbol);

      ALTER TABLE paper_positions ADD COLUMN tp_stage INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE paper_positions ADD COLUMN initial_qty REAL;
      ALTER TABLE paper_positions ADD COLUMN realized_pnl REAL NOT NULL DEFAULT 0;
      ALTER TABLE paper_positions ADD COLUMN trail_active INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE paper_positions ADD COLUMN meta TEXT NOT NULL DEFAULT '{}';
    `,
  },
  {
    version: 3,
    name: 'ai_analyst',
    sql: `
      CREATE TABLE IF NOT EXISTS ai_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        signal_id INTEGER,
        symbol TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'heuristic',
        model TEXT NOT NULL DEFAULT '',
        engine_decision TEXT NOT NULL DEFAULT 'HOLD',
        engine_confidence REAL NOT NULL DEFAULT 0,
        engine_score REAL NOT NULL DEFAULT 0,
        direction TEXT NOT NULL DEFAULT 'FLAT',
        decision TEXT NOT NULL DEFAULT 'HOLD',
        confidence REAL NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        key_risks TEXT NOT NULL DEFAULT '[]',
        valid INTEGER NOT NULL DEFAULT 0,
        fallback INTEGER NOT NULL DEFAULT 0,
        applied INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        latency_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_ai_decisions_ts ON ai_decisions (ts DESC);
      CREATE INDEX IF NOT EXISTS idx_ai_decisions_symbol ON ai_decisions (symbol);

      ALTER TABLE signals ADD COLUMN ai_provider TEXT NOT NULL DEFAULT '';
      ALTER TABLE signals ADD COLUMN ai_model TEXT NOT NULL DEFAULT '';
      ALTER TABLE signals ADD COLUMN ai_direction TEXT NOT NULL DEFAULT '';
      ALTER TABLE signals ADD COLUMN ai_confidence REAL;
      ALTER TABLE signals ADD COLUMN ai_reason TEXT NOT NULL DEFAULT '';
      ALTER TABLE signals ADD COLUMN ai_fallback INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // DeepSeek is the single AI trade-analysis brain: every verdict (desk
    // approval + scanner verdict) records whether it was produced while the
    // brain was DEGRADED and why (MISSING_KEY, DEEPSEEK_UNAUTHORIZED,
    // DEEPSEEK_PAYMENT_REQUIRED, DEEPSEEK_RATE_LIMITED, DEEPSEEK_TIMEOUT,
    // DEEPSEEK_NETWORK, DEEPSEEK_PARSE, DEEPSEEK_HTTP). Degraded verdicts are
    // advisory-only (fail-closed) and can never open or close a position.
    version: 4,
    name: 'trade_brain_degraded_audit',
    sql: `
      ALTER TABLE deepseek_approvals ADD COLUMN degraded INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE deepseek_approvals ADD COLUMN degrade_reason TEXT NOT NULL DEFAULT '';
      ALTER TABLE ai_decisions ADD COLUMN degraded INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE ai_decisions ADD COLUMN degrade_reason TEXT NOT NULL DEFAULT '';
    `,
  },
];
