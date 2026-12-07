/** @type {Map<string, { count: number; limit: number; resetAt: number }>} */
const buckets = new Map();
const MAX_KEYS = 10_000;
const SWEEP_INTERVAL_MS = 30_000;

let globalWindowResetAt = 0;
let globalWindowCount = 0;

function sweepExpired(now) {
  for (const [entryKey, entry] of buckets) {
    if (now >= entry.resetAt) buckets.delete(entryKey);
  }
}

const sweepTimer = setInterval(() => {
  sweepExpired(Date.now());
}, SWEEP_INTERVAL_MS);
sweepTimer.unref?.();

function makeRoomForKey(now) {
  if (buckets.size < MAX_KEYS) return true;
  sweepExpired(now);
  if (buckets.size < MAX_KEYS) return true;
  // Never evict an actively rate-limited offender in favor of a fresh key.
  for (const [entryKey, entry] of buckets) {
    if (entry.count < entry.limit) {
      buckets.delete(entryKey);
      return true;
    }
  }
  return false;
}

/**
 * Global traffic ceiling across all IPs to contain distributed floods.
 * @param {number} [now]
 * @returns {{ allowed: boolean; retryAfterSeconds: number }}
 */
export function checkGlobalCeiling(now = Date.now()) {
  if (process.env.AFTERFRAME_RATE_LIMIT === 'off') {
    return { allowed: true, retryAfterSeconds: 0 };
  }
  const limit = Math.max(60, Number(process.env.AFTERFRAME_GLOBAL_RPM) || 600);
  if (now >= globalWindowResetAt) {
    globalWindowResetAt = now + 60_000;
    globalWindowCount = 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (globalWindowCount >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((globalWindowResetAt - now) / 1000)),
    };
  }
  globalWindowCount += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * @param {string} scope
 * @param {string} clientIp
 * @param {{ limit: number; windowMs: number }} policy
 * @param {number} [now]
 * @returns {{ allowed: boolean; remaining: number; retryAfterSeconds: number }}
 */
export function checkRateLimit(scope, clientIp, policy, now = Date.now()) {
  if (process.env.AFTERFRAME_RATE_LIMIT === 'off') {
    return { allowed: true, remaining: policy.limit, retryAfterSeconds: 0 };
  }
  const key = `${scope}:${clientIp || 'unknown'}`;
  const existing = buckets.get(key);
  if (!existing || now >= existing.resetAt) {
    if (existing) buckets.delete(key);
    if (!makeRoomForKey(now)) {
      return { allowed: false, remaining: 0, retryAfterSeconds: 5 };
    }
    buckets.set(key, { count: 1, limit: policy.limit, resetAt: now + policy.windowMs });
    return { allowed: true, remaining: Math.max(0, policy.limit - 1), retryAfterSeconds: 0 };
  }
  if (existing.count >= policy.limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }
  existing.count += 1;
  existing.limit = policy.limit;
  return { allowed: true, remaining: Math.max(0, policy.limit - existing.count), retryAfterSeconds: 0 };
}

export function resetRateLimits() {
  buckets.clear();
  globalWindowResetAt = 0;
  globalWindowCount = 0;
}
