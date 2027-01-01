// Social signal monitor for new listings.
//
// HONEST / NO SIMULATION: no verified social feed (X / Telegram / analytics
// API) is connected in this build. Mention velocity, mention count and
// sentiment used to be generated with a seeded PRNG and fed into the desk
// confidence score - they are now reported as UNKNOWN and carry NO weight in
// any decision. Only the static catalogue facts (handles, follower counts,
// verification flag, last-post age) are exposed for the dashboard, and the
// social bonus is always 0%.
import { UNKNOWN } from './tradeBrain.js';

export const DEFAULT_SOCIAL_CONFIG = {
  enabled: true,
  confidenceBonusPct: 10, // legacy "+10% rule" - inactive while the feed is UNKNOWN
  minFollowers: 5_000,
  minEngagementRate: 2.0,
  minMentions1h: 60,
  maxPostAgeMinutes: 180,
  spikeThresholdPct: 35,
};

const BUCKET_MS = 5 * 60 * 1000;
const round1 = (v) => Math.round(v * 10) / 10;

const seenAlerts = new Set();

export const SOCIAL_UNAVAILABLE_NOTE =
  'Social momentum is UNKNOWN: no verified social feed is connected - mention velocity, mentions/h and sentiment are not simulated and carry no weight in any decision';

export function evaluateSocial({ listing, config = {}, now = Date.now() }) {
  const cfg = { ...DEFAULT_SOCIAL_CONFIG, ...config };
  const profile = listing?.socials ?? null;
  const x = profile?.x ?? null;
  const telegram = profile?.telegram ?? null;
  const website = profile?.website ?? null;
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

  // Everything that would need a live social feed is UNKNOWN - never simulated.
  const alerts = [];
  if (profile && verified) alerts.push({ kind: 'verified', message: 'Verified social profile on file (no live feed connected)' });
  if (profile && lastPost !== null && lastPost <= 30) alerts.push({ kind: 'fresh_post', message: 'Last recorded post is within 30 minutes' });
  if (profile && engagementRate < 1.5) alerts.push({ kind: 'low_engagement', message: 'Recorded engagement rate is low' });

  const summary = profile ? SOCIAL_UNAVAILABLE_NOTE : `No social profile on file - ${SOCIAL_UNAVAILABLE_NOTE}`;

  return {
    enabled: cfg.enabled,
    available: false,
    dataSource: UNKNOWN,
    present: Boolean(profile),
    score: null,
    qualifies: false, // never qualifies without a verified feed
    bonusPct: 0,
    multiplier: 1,
    followers,
    members,
    engagementRate: round1(engagementRate),
    mentions1h: null,
    baselineMentions: null,
    velocityPct: null,
    sentiment: null,
    lastPostMinutes: lastPost,
    verified,
    handles,
    alerts,
    simulated: false,
    usedInDecisions: false,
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
        available: social.available,
        dataSource: social.dataSource,
        simulated: social.simulated,
        usedInDecisions: social.usedInDecisions,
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
