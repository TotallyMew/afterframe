import { Transform } from 'node:stream';
import { logSecurityEvent } from './security-log.mjs';

const MB = 1024 * 1024;
const MAX_IP_TRACKERS = 10_000;

function readPositiveNumber(envName, fallback) {
  const raw = Number(process.env[envName]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function isKillSwitchEnabled(envName) {
  const value = process.env[envName]?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
}

const KILL_SWITCHES = {
  archive_proxy: 'AFTERFRAME_DISABLE_ARCHIVE_PROXY',
  comic_proxy: 'AFTERFRAME_DISABLE_COMIC_PROXY',
  emnex: 'AFTERFRAME_DISABLE_EMNEX',
};

function utcDayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function utcMonthKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 7);
}

let egressDay = utcDayKey();
let egressMonth = utcMonthKey();
let dailyEgressBytes = 0;
let monthlyEgressBytes = 0;
let lastBudgetAlertAt = 0;

/** @type {Map<string, { day: string; total: number; perIp: Map<string, number> }>} */
const providerUsage = new Map();

function rolloverEgress(now = Date.now()) {
  const day = utcDayKey(now);
  const month = utcMonthKey(now);
  if (day !== egressDay) {
    egressDay = day;
    dailyEgressBytes = 0;
  }
  if (month !== egressMonth) {
    egressMonth = month;
    monthlyEgressBytes = 0;
  }
}

export function isFeatureDisabled(feature) {
  const envName = KILL_SWITCHES[feature];
  return envName ? isKillSwitchEnabled(envName) : false;
}

/**
 * Check whether an egress-heavy feature is allowed to serve traffic right now.
 * Defaults reserve ~30 GB/month (~$1.50 Railway egress) and 2 GB/day so media
 * proxying sheds load gracefully long before approaching the $25/mo hard ceiling.
 * @param {'archive_proxy' | 'comic_proxy'} feature
 * @param {number} [now]
 */
export function canSpendEgress(feature, now = Date.now()) {
  if (isFeatureDisabled(feature)) {
    return { allowed: false, reason: 'kill_switch', message: 'This media proxy is temporarily disabled.' };
  }
  rolloverEgress(now);
  const dailyLimitBytes = readPositiveNumber('AFTERFRAME_DAILY_EGRESS_MB', 2048) * MB;
  const monthlyLimitBytes = readPositiveNumber('AFTERFRAME_MONTHLY_EGRESS_MB', 30_720) * MB;
  if (dailyEgressBytes >= dailyLimitBytes || monthlyEgressBytes >= monthlyLimitBytes) {
    if (now - lastBudgetAlertAt > 300_000) {
      lastBudgetAlertAt = now;
      logSecurityEvent('egress_budget_exceeded', {
        feature,
        dailyMb: Math.round(dailyEgressBytes / MB),
        monthlyMb: Math.round(monthlyEgressBytes / MB),
      });
    }
    return {
      allowed: false,
      reason: 'budget_exceeded',
      message: 'Media proxy bandwidth budget has been reached. Try direct playback or try again later.',
    };
  }
  return { allowed: true };
}

export function recordEgressBytes(feature, bytes, now = Date.now()) {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  rolloverEgress(now);
  dailyEgressBytes += bytes;
  monthlyEgressBytes += bytes;
  void feature;
}

/**
 * Create a Transform stream that enforces a strict per-response byte ceiling
 * and records every transferred byte against the application egress budget.
 * @param {number} maxBytes
 * @param {'archive_proxy' | 'comic_proxy'} feature
 */
export function createByteCapStream(maxBytes, feature) {
  let streamed = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      const size = chunk.length;
      if (streamed + size > maxBytes) {
        const remaining = maxBytes - streamed;
        if (remaining > 0) {
          streamed += remaining;
          recordEgressBytes(feature, remaining);
        }
        const error = Object.assign(new Error('Proxied media stream exceeded byte limit.'), {
          code: 'ERR_STREAM_BYTE_LIMIT',
        });
        callback(error);
        return;
      }
      streamed += size;
      recordEgressBytes(feature, size);
      callback(null, chunk);
    },
  });
}

/**
 * Enforce daily global and per-IP call quotas for expensive external providers.
 * @param {string} provider
 * @param {string} clientIp
 * @param {{ dailyGlobal: number; dailyPerIp?: number }} limits
 * @param {number} [now]
 */
export function consumeProviderBudget(provider, clientIp, limits, now = Date.now()) {
  if (process.env.AFTERFRAME_RATE_LIMIT === 'off') return { allowed: true };
  const day = utcDayKey(now);
  let state = providerUsage.get(provider);
  if (!state || state.day !== day) {
    state = { day, total: 0, perIp: new Map() };
    providerUsage.set(provider, state);
  }
  const ipKey = clientIp || 'unknown';
  const ipCount = state.perIp.get(ipKey) || 0;
  if (state.total >= limits.dailyGlobal) {
    logSecurityEvent('provider_budget_exceeded', { provider, scope: 'global', total: state.total });
    return { allowed: false, scope: 'global' };
  }
  if (limits.dailyPerIp && ipCount >= limits.dailyPerIp) {
    logSecurityEvent('provider_budget_exceeded', { provider, scope: 'ip', ip: ipKey });
    return { allowed: false, scope: 'ip' };
  }
  state.total += 1;
  if (limits.dailyPerIp) {
    if (!state.perIp.has(ipKey) && state.perIp.size >= MAX_IP_TRACKERS) {
      const oldest = state.perIp.keys().next().value;
      if (oldest) state.perIp.delete(oldest);
    }
    state.perIp.set(ipKey, ipCount + 1);
  }
  return { allowed: true, remainingGlobal: limits.dailyGlobal - state.total };
}

export function budgetSnapshot(now = Date.now()) {
  rolloverEgress(now);
  return {
    day: egressDay,
    month: egressMonth,
    dailyEgressBytes,
    monthlyEgressBytes,
    providers: Object.fromEntries([...providerUsage.entries()].map(([name, state]) => [name, { day: state.day, total: state.total }])),
  };
}

export function resetBudgets() {
  egressDay = utcDayKey();
  egressMonth = utcMonthKey();
  dailyEgressBytes = 0;
  monthlyEgressBytes = 0;
  lastBudgetAlertAt = 0;
  providerUsage.clear();
}
