// Social signal monitor for new listings.
//
// The simulator derives mention velocity + sentiment from each listing's
// social profile (X, Telegram, website) in 5-minute buckets so the numbers
// move in real time. The desk's "+10% rule": when a listing shows a verified,
// actively engaged social presence with a healthy mention rate it earns a 10%
// confidence boost before the AI approval step.
import { hashString, mulberry32 } from '../data/universe.js';

export const DEFAULT_SOCIAL_CONFIG = {
  enabled: true,
  confidenceBonusPct: 10, // "+10% rule"
  minFollowers: 5_000,
  minEngagementRate: 2.0,
  minMentions1h: 60,
  maxPostAgeMinutes: 180,
  spikeThresholdPct: 35,
};

const BUCKET_MS = 5 * 60 * 1000;
const round1 = (v) => Math.round(v * 10) / 10;
const clamp = (v, min = 0, max = 100) => Math.max(min, Math.min(max, v));

const seenAlerts = new Set();

function bucketMentions(basePerHour, symbol, bucket) {
  const rand = mulberry32(hashString(`social:${symbol}:${bucket}`));
  const perBucket = basePerHour / (60 / 5);
  return Math.round(perBucket * (0.55 + rand() * 1.1));
}

function baseMentionsPerHour(profile) {
  if (!profile) return 0;
  const followers = profile.x?.followers ?? profile.telegram?.members ?? 0;
  const engagement = profile.x?.engagementRate ?? 1;
  return Math.max(0, (followers / 1000) * engagement * 2.2);
}

function mentionsLastHour(basePerHour, symbol, now) {
  const bucket = Math.floor(now / BUCKET_MS);
  let total = 0;
  for (let i = 0; i < 12; i += 1) total += bucketMentions(basePerHour, symbol, bucket - i);
  return total;
}

export function evaluateSocial({ listing, config = {}, now = Date.now() }) {
  const cfg = { ...DEFAULT_SOCIAL_CONFIG, ...config };
  const profile = listing?.socials ?? null;
  if (!profile) {
    return {
      enabled: cfg.enabled,
      present: false,
      score: 0,
      qualifies: false,
      bonusPct: 0,
      multiplier: 1,
      followers: 0,
      engagementRate: 0,
      mentions1h: 0,
      baselineMentions: 0,
      velocityPct: 0,
      sentiment: 50,
      lastPostMinutes: null,
      verified: false,
      handles: [],
      alerts: [],
      summary: 'No social presence found - no social bonus applied',
    };
  }
  const x = profile.x ?? null;
  const telegram = profile.telegram ?? null;
  const website = profile.website ?? null;
  const followers = x?.followers ?? 0;
  const members = telegram?.members ?? 0;
  const engagementRate = Number(x?.engagementRate ?? 0);
  const lastPostMinutes = Math.min(
    x?.lastPostMinutes ?? Infinity,
    telegram?.lastMessageMinutes ?? Infinity,
    website?.lastCheckedMinutes ?? Infinity
  );
  const lastPost = Number.isFinite(lastPostMinutes) ? Math.round(lastPostMinutes) : null;
  const verified = Boolean(x?.verified || telegram?.verified || website?.verified);
  const handles = [x?.handle, telegram?.handle, website?.url].filter(Boolean);

  const baseline = baseMentionsPerHour(profile);
  const mentions1h = mentionsLastHour(baseline, listing.symbol, now);
  const velocityPct = baseline > 0 ? (mentions1h / baseline - 1) * 100 : 0;

  const engagementScore = clamp((engagementRate / 6) * 100);
  const audienceScore = clamp(((Math.log10(Math.max(10, followers + members)) - 3) / 2.6) * 100);
  const recencyScore = lastPost === null ? 0 : clamp(100 - (lastPost / 720) * 100);
  const verifyScore = verified ? 100 : 35;
  const velocityScore = clamp(50 + velocityPct * 0.8);
  const score = clamp(audienceScore * 0.25 + engagementScore * 0.3 + recencyScore * 0.15 + verifyScore * 0.15 + velocityScore * 0.15);

  const sentiment = clamp(50 + engagementRate * 7 + (verified ? 10 : 0) + velocityPct * 0.12 + (lastPost !== null && lastPost <= 60 ? 6 : 0));

  const qualifies = Boolean(
    cfg.enabled &&
      verified &&
      followers + members >= cfg.minFollowers &&
      engagementRate >= cfg.minEngagementRate &&
      lastPost !== null &&
      lastPost <= cfg.maxPostAgeMinutes &&
      mentions1h >= cfg.minMentions1h
  );
  const bonusPct = qualifies ? cfg.confidenceBonusPct : 0;
  const alerts = [];
  if (velocityPct >= cfg.spikeThresholdPct) alerts.push({ kind: 'mention_spike', message: `Mention velocity +${velocityPct.toFixed(0)}% vs baseline` });
  if (verified) alerts.push({ kind: 'verified', message: 'Verified social presence' });
  if (lastPost !== null && lastPost <= 30) alerts.push({ kind: 'fresh_post', message: 'Team posted within the last 30 minutes' });
  if (!qualifies && engagementRate < 1.5) alerts.push({ kind: 'low_engagement', message: 'Low engagement rate - weak organic interest' });

  const summary = qualifies
    ? `Verified socials (${followers.toLocaleString('en-US')} followers, ${round1(engagementRate)}% engagement, ${mentions1h} mentions/h) - +${bonusPct}% confidence`
    : `No social bonus: ${verified ? '' : 'unverified '}${followers + members < cfg.minFollowers ? 'audience below threshold ' : ''}${engagementRate < cfg.minEngagementRate ? 'engagement below threshold ' : ''}${mentions1h < cfg.minMentions1h ? 'mention rate below threshold ' : ''}`.trim();

  return {
    enabled: cfg.enabled,
    present: true,
    score: round1(score),
    qualifies,
    bonusPct,
    multiplier: 1 + bonusPct / 100,
    followers,
    members,
    engagementRate: round1(engagementRate),
    mentions1h,
    baselineMentions: Math.round(baseline),
    velocityPct: round1(velocityPct),
    sentiment: round1(sentiment),
    lastPostMinutes: lastPost,
    verified,
    handles,
    alerts,
    summary,
  };
}

// Compact board row for the Social Monitor panel.
export function getSocialBoard({ listings = [], config = {}, now = Date.now() } = {}) {
  return listings
    .map((listing) => {
      const social = evaluateSocial({ listing, config, now });
      return {
        symbol: listing.symbol,
        name: listing.name,
        category: listing.category,
        handles: social.handles,
        verified: social.verified,
        followers: social.followers,
        members: social.members,
        engagementRate: social.engagementRate,
        mentions1h: social.mentions1h,
        velocityPct: social.velocityPct,
        sentiment: social.sentiment,
        lastPostMinutes: social.lastPostMinutes,
        score: social.score,
        qualifies: social.qualifies,
        bonusPct: social.bonusPct,
        alerts: social.alerts,
        summary: social.summary,
      };
    })
    .sort((a, b) => b.score - a.score);
}

// Emit deduped social alerts onto the event bus for the live dashboard feed.
export function scanSocialAlerts({ listings = [], config = {}, now = Date.now(), logEvent = null, eventBus = null } = {}) {
  const bucket = Math.floor(now / BUCKET_MS);
  const emitted = [];
  for (const listing of listings) {
    const social = evaluateSocial({ listing, config, now });
    if (!social.present) continue;
    for (const alert of social.alerts) {
      if (alert.kind === 'low_engagement' || alert.kind === 'verified') continue;
      const key = `${listing.symbol}:${alert.kind}:${bucket}`;
      if (seenAlerts.has(key)) continue;
      seenAlerts.add(key);
      const payload = { symbol: listing.symbol, name: listing.name, kind: alert.kind, message: alert.message, mentions1h: social.mentions1h, velocityPct: social.velocityPct, ts: now };
      emitted.push(payload);
      if (typeof logEvent === 'function') {
        logEvent({ level: 'info', category: 'social', message: `Social signal ${listing.symbol}: ${alert.message}`, meta: payload });
      }
      if (eventBus && typeof eventBus.publish === 'function') eventBus.publish('social', payload);
    }
  }
  if (seenAlerts.size > 400) seenAlerts.clear();
  return emitted;
}
