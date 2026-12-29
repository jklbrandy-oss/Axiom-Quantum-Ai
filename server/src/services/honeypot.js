// Honeypot hard-skip filter for the new-listing desk.
//
// Eight hard-skip rules mirror the checks a launch scanner runs before any
// capital is committed (GoPlus / CryptoShield / Solana RPC):
//   1. mint authority renounced
//   2. freeze authority renounced
//   3. sell tax below the ceiling
//   4. tax immutable (owner cannot change fees after launch)
//   5. liquidity locked or burned
//   6. dust-sell simulation succeeded (token is actually sellable)
//   7. no blacklist / owner blacklist / pause privilege
//   8. holder concentration within limits (top holder + top 10)
//
// Plus a young-listing guard: listings younger than 30 minutes by default
// must have secured liquidity AND both authorities renounced before the desk
// may touch them. Any failed check is a HARD SKIP - no override, no score.

export const DEFAULT_HONEYPOT_FILTERS = {
  maxSellTaxPct: 5,
  maxBuyTaxPct: 5,
  maxTopHolderPct: 25,
  maxTop10HolderPct: 60,
  minLpLockedPct: 95,
  youngListingMinutes: 30,
};

export const HONEYPOT_RULES = [
  { id: 'mint_authority', label: 'Mint authority renounced', description: 'Deployer can no longer mint new supply.' },
  { id: 'freeze_authority', label: 'Freeze authority renounced', description: 'Deployer can no longer freeze holder accounts.' },
  { id: 'sell_tax', label: 'Sell tax within ceiling', description: 'Sell tax must be at or below the configured ceiling.' },
  { id: 'mutable_tax', label: 'Tax immutable', description: 'Owner cannot change buy/sell tax after launch.' },
  { id: 'lp_secured', label: 'Liquidity locked or burned', description: 'LP tokens are locked in a locker, burned, or sent to the burn address.' },
  { id: 'sell_simulation', label: 'Dust-sell simulation passed', description: 'A simulated sell routes without reverting (not a honeypot).' },
  { id: 'blacklist_privileges', label: 'No blacklist / pause privileges', description: 'Token has no blacklist or owner-pausable transfer logic.' },
  { id: 'holder_concentration', label: 'Holder concentration within limits', description: 'Top holder and top-10 wallets stay below concentration ceilings.' },
];

const round1 = (v) => Math.round(v * 10) / 10;

export function isLpSecured(launch = {}, minLockedPct = DEFAULT_HONEYPOT_FILTERS.minLpLockedPct) {
  if (launch.lpBurned) return true;
  if (launch.lpOwner === 'burn') return true;
  const lockedPct = Number(launch.lpLockedPct ?? (launch.lpLocked ? 100 : 0));
  return Boolean(launch.lpLocked) && lockedPct >= minLockedPct;
}

export function evaluateHoneypot({ listing, filters = {}, now = Date.now() }) {
  const cfg = { ...DEFAULT_HONEYPOT_FILTERS, ...filters };
  const launch = listing?.launch ?? {};
  const listedAt = listing?.listedAt ?? now;
  const ageMinutes = Math.max(0, (now - listedAt) / 60000);
  const youngListing = ageMinutes < cfg.youngListingMinutes;
  const lpSecured = isLpSecured(launch, cfg.minLpLockedPct);

  const checks = [];
  const add = (id, passed, detail, value, threshold) => {
    const rule = HONEYPOT_RULES.find((r) => r.id === id);
    checks.push({ id, label: rule.label, passed: Boolean(passed), detail, value, threshold });
  };

  add(
    'mint_authority',
    launch.mintAuthorityRenounced === true,
    launch.mintAuthorityRenounced ? 'Mint authority renounced' : 'Mint authority still active - deployer can inflate supply',
    Boolean(launch.mintAuthorityRenounced),
    true
  );
  add(
    'freeze_authority',
    launch.freezeAuthorityRenounced === true,
    launch.freezeAuthorityRenounced ? 'Freeze authority renounced' : 'Freeze authority still active - holders can be frozen',
    Boolean(launch.freezeAuthorityRenounced),
    true
  );
  const sellTaxPct = Number(launch.sellTaxPct ?? 0);
  add(
    'sell_tax',
    sellTaxPct <= cfg.maxSellTaxPct,
    `Sell tax ${round1(sellTaxPct)}% ${sellTaxPct <= cfg.maxSellTaxPct ? 'within' : 'exceeds'} ${cfg.maxSellTaxPct}% ceiling`,
    sellTaxPct,
    cfg.maxSellTaxPct
  );
  add(
    'mutable_tax',
    launch.ownerCanModifyTax !== true,
    launch.ownerCanModifyTax ? 'Owner can raise taxes after launch' : 'Tax is immutable',
    Boolean(launch.ownerCanModifyTax),
    false
  );
  add(
    'lp_secured',
    lpSecured,
    lpSecured
      ? launch.lpBurned || launch.lpOwner === 'burn'
        ? 'Liquidity burned'
        : `Liquidity locked (${round1(Number(launch.lpLockedPct ?? 100))}%)`
      : `Liquidity held by ${launch.lpOwner || 'deployer'} - LP not locked or burned`,
    { lpLocked: Boolean(launch.lpLocked), lpBurned: Boolean(launch.lpBurned), lpLockedPct: Number(launch.lpLockedPct ?? 0), lpOwner: launch.lpOwner ?? 'unknown' },
    { lockedOrBurned: true, minLockedPct: cfg.minLpLockedPct }
  );
  const sim = launch.sellSimulation ?? { passed: false, note: 'No sell simulation on record' };
  add(
    'sell_simulation',
    sim.passed === true,
    sim.passed ? sim.note || 'Dust sell routed successfully' : sim.note || 'Simulated sell failed - possible honeypot',
    { passed: sim.passed === true, slippagePct: sim.slippagePct ?? null, latencyMs: sim.latencyMs ?? null },
    true
  );
  const privileged = launch.blacklistEnabled === true || launch.ownerCanBlacklist === true || launch.pauseEnabled === true;
  add(
    'blacklist_privileges',
    !privileged,
    privileged ? 'Blacklist or pause privilege detected' : 'No blacklist or pause functions',
    {
      blacklistEnabled: Boolean(launch.blacklistEnabled),
      ownerCanBlacklist: Boolean(launch.ownerCanBlacklist),
      pauseEnabled: Boolean(launch.pauseEnabled),
    },
    false
  );
  const topHolderPct = Number(launch.topHolderPct ?? 0);
  const top10HolderPct = Number(launch.top10HolderPct ?? 0);
  const concentrationOk = topHolderPct <= cfg.maxTopHolderPct && top10HolderPct <= cfg.maxTop10HolderPct;
  add(
    'holder_concentration',
    concentrationOk,
    `Top holder ${round1(topHolderPct)}% (max ${cfg.maxTopHolderPct}%), top 10 ${round1(top10HolderPct)}% (max ${cfg.maxTop10HolderPct}%)`,
    { topHolderPct: round1(topHolderPct), top10HolderPct: round1(top10HolderPct) },
    { maxTopHolderPct: cfg.maxTopHolderPct, maxTop10HolderPct: cfg.maxTop10HolderPct }
  );

  const failedRules = checks.filter((c) => !c.passed);
  // Young-listing guard: sub-30m launches need secured LP + renounced authorities.
  const youngGuardReasons = [];
  if (youngListing) {
    if (!lpSecured) youngGuardReasons.push('liquidity not locked or burned');
    if (launch.mintAuthorityRenounced !== true) youngGuardReasons.push('mint authority active');
    if (launch.freezeAuthorityRenounced !== true) youngGuardReasons.push('freeze authority active');
  }
  const youngGuardBlocked = youngListing && youngGuardReasons.length > 0;
  const passed = failedRules.length === 0 && !youngGuardBlocked;
  const blockers = [
    ...failedRules.map((c) => c.label),
    ...(youngGuardBlocked ? [`young-listing guard (${youngGuardReasons.join(', ')})`] : []),
  ];
  const summary = passed
    ? `Clean launch (${Math.round(ageMinutes)}m old) - all ${checks.length} honeypot checks passed${youngListing ? ' + young-listing guard' : ''}`
    : `HARD SKIP: ${failedRules.length} honeypot rule${failedRules.length === 1 ? '' : 's'} failed (${failedRules.map((c) => c.id).join(', ')}${youngGuardBlocked ? `; young-listing guard: ${youngGuardReasons.join(', ')}` : ''})`;

  return {
    passed,
    hardSkip: !passed,
    youngListing,
    youngGuardBlocked,
    youngGuardReasons,
    lpSecured,
    ageMinutes: Math.round(ageMinutes * 10) / 10,
    checks,
    failedRules: failedRules.map((c) => ({ id: c.id, label: c.label, detail: c.detail })),
    blockers,
    ruleCount: checks.length,
    passedCount: checks.filter((c) => c.passed).length,
    summary,
    filters: cfg,
  };
}

export function describeHoneypotRules(filters = {}) {
  return { rules: HONEYPOT_RULES, filters: { ...DEFAULT_HONEYPOT_FILTERS, ...filters } };
}
