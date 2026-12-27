import { Transform } from 'node:stream';
import pg from 'pg';
import { logSecurityEvent } from './security-log.mjs';

const MB = 1024 * 1024;
const MAX_IP_TRACKERS = 10_000;
const FLUSH_INTERVAL_MS = 30_000;
const FLUSH_BYTE_THRESHOLD = 5 * MB;
const STALE_BUDGET_MS = 45 * 86_400_000;

function readPositiveNumber(envName, fallback) {
  const raw = Number(process.env[envName]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function isKillSwitchEnabled(envName) {
  const value = process.env[envName]?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
}

const KILL_SWITCHES = {
  binge: 'AFTERFRAME_DISABLE_BINGE',
  archive_proxy: 'AFTERFRAME_DISABLE_ARCHIVE_PROXY',
  comic_proxy: 'AFTERFRAME_DISABLE_COMIC_PROXY',
  emnex: 'AFTERFRAME_DISABLE_EMNEX',
  emnexmovies: 'AFTERFRAME_DISABLE_EMNEX_MOVIES',
};

function utcDayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function utcMonthKey(now = Date.now()) {
  const date = new Date(now);
  const anchor = new Date(process.env.AFTERFRAME_BILLING_ANCHOR || '');
  if (Number.isFinite(anchor.getTime())) {
    const boundary = new Date(date);
    const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
    boundary.setUTCDate(Math.min(anchor.getUTCDate(), end.getUTCDate()));
    boundary.setUTCHours(anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds(), anchor.getUTCMilliseconds());
    if (date < boundary) date.setUTCMonth(date.getUTCMonth() - 1, 1);
  }
  return date.toISOString().slice(0, 7);
}

let egressDay = utcDayKey();
let egressMonth = utcMonthKey();
let dailyEgressBytes = 0;
let monthlyEgressBytes = 0;
let pendingDailyBytes = 0;
let pendingMonthlyBytes = 0;
let lastBudgetAlertAt = 0;
let reservedBytes = 0;
const carry = new Map();
function preserve(key, bytes) {
  if (budgetStore && bytes > 0) carry.set(key, (carry.get(key) || 0) + bytes);
}

/** @type {Map<string, { day: string; total: number; pendingDelta: number; perIp: Map<string, number> }>} */
const providerUsage = new Map();

/** @type {{ load(keys: string[]): Promise<Map<string, number>>; addDeltas(deltas: Array<[string, number]>, now: number): Promise<Map<string, number>>; close(): Promise<void> } | null} */
let budgetStore = null;
/** @type {ReturnType<typeof setInterval> | null} */
let flushTimer = null;
/** @type {Promise<void> | null} */
let flushInFlight = null;

function createPostgresBudgetStore(connectionString) {
  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });
  pool.on('error', () => {});
  let schemaReady = null;
  let lastPruneDay;
  async function ensureSchema() {
    schemaReady ??= pool.query(`
      CREATE TABLE IF NOT EXISTS afterframe_usage_budgets (
        bucket_key text PRIMARY KEY,
        total bigint NOT NULL,
        updated_at bigint NOT NULL
      )
    `).catch(err => { schemaReady = null; throw err; });
    await schemaReady;
  }
  return {
    async load(keys) {
      await ensureSchema();
      const map = new Map();
      if (!keys.length) return map;
      const result = await pool.query(
        'SELECT bucket_key, total FROM afterframe_usage_budgets WHERE bucket_key = ANY($1::text[])',
        [keys],
      );
      for (const row of result.rows) {
        map.set(row.bucket_key, Number(row.total) || 0);
      }
      return map;
    },
    async addDeltas(deltas, now) {
      await ensureSchema();
      // One atomic statement prevents a failed flush from double-counting
      // the first few buckets on retry.
      const result = await pool.query(
        `INSERT INTO afterframe_usage_budgets (bucket_key, total, updated_at)
         SELECT key, delta, $3 FROM unnest($1::text[], $2::bigint[]) AS changes(key, delta)
         ON CONFLICT (bucket_key) DO UPDATE
           SET total = afterframe_usage_budgets.total + EXCLUDED.total,
               updated_at = GREATEST(afterframe_usage_budgets.updated_at, EXCLUDED.updated_at)
         RETURNING bucket_key, total`,
        [deltas.map(([key]) => key), deltas.map(([, delta]) => delta), now],
      );
      const day = utcDayKey(now);
      if (lastPruneDay !== day) {
        await pool.query('DELETE FROM afterframe_usage_budgets WHERE updated_at < $1', [now - STALE_BUDGET_MS])
          .then(() => { lastPruneDay = day; }).catch(() => {});
      }
      return new Map(result.rows.map(row => [row.bucket_key, Number(row.total)]));
    },
    async close() {
      await pool.end();
    },
  };
}

function rolloverEgress(now = Date.now()) {
  const day = utcDayKey(now);
  const month = utcMonthKey(now);
  if (day !== egressDay) {
    preserve(`egress:day:${egressDay}`, pendingDailyBytes);
    egressDay = day;
    dailyEgressBytes = 0;
    pendingDailyBytes = 0;
  }
  if (month !== egressMonth) {
    preserve(`egress:month:${egressMonth}`, pendingMonthlyBytes);
    egressMonth = month;
    monthlyEgressBytes = 0;
    pendingMonthlyBytes = 0;
  }
}

/**
 * Hydrate daily/monthly egress and provider budgets from persistent storage
 * so container restarts and redeploys cannot reset budget caps.
 * @param {{ databaseUrl?: string; store?: { load(keys: string[]): Promise<Map<string, number>>; addDeltas(deltas: Array<[string, number]>, now: number): Promise<Map<string, number>>; close(): Promise<void> } }} [options]
 */
export async function initBudgetStore(options = {}) {
  const store = options.store ?? (() => {
    const dbUrl = (options.databaseUrl ?? process.env.DATABASE_URL ?? '').trim();
    return dbUrl ? createPostgresBudgetStore(dbUrl) : null;
  })();
  budgetStore = store;
  if (!store) return;

  rolloverEgress();
  const dayKey = `egress:day:${egressDay}`;
  const monthKey = `egress:month:${egressMonth}`;
  const knownProviders = ['emnex', 'emnexmovies', 'omdb'];
  const providerKeys = knownProviders.map(name => `provider:${name}:${egressDay}`);

  try {
    const loaded = await store.load([dayKey, monthKey, ...providerKeys]);
    dailyEgressBytes = Math.max(dailyEgressBytes, loaded.get(dayKey) || 0);
    monthlyEgressBytes = Math.max(monthlyEgressBytes, loaded.get(monthKey) || 0);
    for (const name of knownProviders) {
      const persisted = loaded.get(`provider:${name}:${egressDay}`) || 0;
      if (persisted > 0) {
        const existing = providerUsage.get(name);
        if (existing && existing.day === egressDay) {
          existing.total = Math.max(existing.total, persisted);
        } else {
          providerUsage.set(name, { day: egressDay, total: persisted, pendingDelta: 0, perIp: new Map() });
        }
      }
    }
  } catch {
    // Keep serving with in-memory budgets if storage is briefly unreachable on boot.
  }

  if (!flushTimer) {
    flushTimer = setInterval(() => { void flushBudgetStore(); }, FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
  }
}

export async function flushBudgetStore(now = Date.now()) {
  if (!budgetStore) return;
  if (flushInFlight) return flushInFlight;

  const flushedDay = egressDay;
  const flushedMonth = egressMonth;
  /** @type {Array<[string, number]>} */
  const deltas = [];
  const previous = [...carry];
  carry.clear();
  deltas.push(...previous);
  const dayKey = `egress:day:${flushedDay}`;
  const monthKey = `egress:month:${flushedMonth}`;
  const dayDelta = pendingDailyBytes;
  const monthDelta = pendingMonthlyBytes;
  if (dayDelta > 0) deltas.push([dayKey, dayDelta]);
  if (monthDelta > 0) deltas.push([monthKey, monthDelta]);

  /** @type {Array<{ provider: string; key: string; delta: number; day: string }>} */
  const providerDeltas = [];
  for (const [provider, state] of providerUsage) {
    if (state.pendingDelta > 0) {
      const key = `provider:${provider}:${state.day}`;
      deltas.push([key, state.pendingDelta]);
      providerDeltas.push({ provider, key, delta: state.pendingDelta, day: state.day });
    }
  }
  if (!deltas.length) {
    rolloverEgress(now);
    return;
  }

  pendingDailyBytes = 0;
  pendingMonthlyBytes = 0;
  for (const entry of providerDeltas) {
    const state = providerUsage.get(entry.provider);
    if (state && state.day === entry.day) state.pendingDelta = Math.max(0, state.pendingDelta - entry.delta);
  }
  rolloverEgress(now);

  flushInFlight = (async () => {
    try {
      const updated = await budgetStore.addDeltas(deltas, now);
      if (egressDay === flushedDay && updated.has(dayKey)) {
        dailyEgressBytes = Math.max(dailyEgressBytes, updated.get(dayKey) || 0);
      }
      if (egressMonth === flushedMonth && updated.has(monthKey)) {
        monthlyEgressBytes = Math.max(monthlyEgressBytes, updated.get(monthKey) || 0);
      }
      for (const entry of providerDeltas) {
        const state = providerUsage.get(entry.provider);
        if (state && state.day === entry.day && updated.has(entry.key)) {
          state.total = Math.max(state.total, updated.get(entry.key) || 0);
        }
      }
    } catch {
      for (const [key, bytes] of previous) preserve(key, bytes);
      if (egressDay === flushedDay) pendingDailyBytes += dayDelta;
      else preserve(dayKey, dayDelta);
      if (egressMonth === flushedMonth) pendingMonthlyBytes += monthDelta;
      else preserve(monthKey, monthDelta);
      for (const entry of providerDeltas) {
        const state = providerUsage.get(entry.provider);
        if (state && state.day === entry.day) state.pendingDelta += entry.delta;
        else preserve(entry.key, entry.delta);
      }
    } finally {
      flushInFlight = null;
    }
  })();
  return flushInFlight;
}

export async function closeBudgetStore() {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  await flushBudgetStore().catch(() => {});
  await flushBudgetStore().catch(() => {});
  const store = budgetStore;
  budgetStore = null;
  await store?.close().catch(() => {});
}

export function isFeatureDisabled(feature) {
  const envName = KILL_SWITCHES[feature];
  return envName ? isKillSwitchEnabled(envName) : false;
}

/**
 * Check whether an egress-heavy feature is allowed to serve traffic right now.
 * Defaults reserve ~30 GB/month (~$1.50 Railway egress) and 2 GB/day so media
 * proxying sheds load before the platform-wide hard ceiling.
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
  if (dailyEgressBytes + reservedBytes >= dailyLimitBytes || monthlyEgressBytes + reservedBytes >= monthlyLimitBytes) {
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
  pendingDailyBytes += bytes;
  pendingMonthlyBytes += bytes;
  if (budgetStore && pendingDailyBytes >= FLUSH_BYTE_THRESHOLD) {
    void flushBudgetStore(now);
  }
  void feature;
}

/**
 * Create a Transform stream that enforces a strict per-response byte ceiling
 * and records every transferred byte against the application egress budget.
 * @param {number} maxBytes
 * @param {'archive_proxy' | 'comic_proxy'} feature
 */
export function createByteCapStream(maxBytes, feature, declaredBytes = 0) {
  const dailyLimit = readPositiveNumber('AFTERFRAME_DAILY_EGRESS_MB', 2048) * MB;
  const monthlyLimit = readPositiveNumber('AFTERFRAME_MONTHLY_EGRESS_MB', 30_720) * MB;
  const available = () => Math.min(dailyLimit - dailyEgressBytes, monthlyLimit - monthlyEgressBytes) - reservedBytes;
  rolloverEgress();
  let held = Number.isSafeInteger(declaredBytes) && declaredBytes > 0 ? declaredBytes : 0;
  if (held > available()) return null;
  reservedBytes += held;
  let streamed = 0;
  return new Transform({
    destroy(error, done) {
      reservedBytes -= held;
      held = 0;
      done(error);
    },
    transform(chunk, _encoding, callback) {
      const size = chunk.length;
      rolloverEgress();
      if (size > available() + held) {
        callback(Object.assign(new Error('Media budget reached'), { code: 'ERR_EGRESS_BUDGET' }));
        return;
      }
      if (streamed + size > maxBytes) {
        const error = Object.assign(new Error('Proxied media stream exceeded byte limit.'), {
          code: 'ERR_STREAM_BYTE_LIMIT',
        });
        callback(error);
        return;
      }
      streamed += size;
      const consumed = Math.min(held, size);
      held -= consumed;
      reservedBytes -= consumed;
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
    if (state) preserve(`provider:${provider}:${state.day}`, state.pendingDelta);
    state = { day, total: 0, pendingDelta: 0, perIp: new Map() };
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
  state.pendingDelta += 1;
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

export function resetProviderBudget(provider) {
  providerUsage.delete(provider);
}

export function resetBudgets() {
  carry.clear();
  egressDay = utcDayKey();
  egressMonth = utcMonthKey();
  dailyEgressBytes = 0;
  monthlyEgressBytes = 0;
  pendingDailyBytes = 0;
  pendingMonthlyBytes = 0;
  lastBudgetAlertAt = 0;
  providerUsage.clear();
}
