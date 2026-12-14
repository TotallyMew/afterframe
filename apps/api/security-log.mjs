import { createHash } from 'node:crypto';

const AGGREGATED_EVENTS = new Set(['rate_limited', 'access_429', 'host_rejected']);
const AGGREGATION_WINDOW_MS = 60_000;
const MAX_AGGREGATE_KEYS = 200;

/** @type {Map<string, { event: string; count: number; sample: Record<string, unknown>; firstAt: number }>} */
const aggregates = new Map();

function sanitizeValue(key, value) {
  if (/pass|secret|token|cookie|auth|credential|key/i.test(key)) return '[REDACTED]';
  if (typeof value === 'string') return value.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').slice(0, 160);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return undefined;
}

export function hashClientIp(ip) {
  if (!ip || typeof ip !== 'string') return 'unknown';
  return createHash('sha256').update(ip).digest('hex').slice(0, 12);
}

function flushAggregates() {
  if (!aggregates.size) return;
  const now = new Date().toISOString();
  for (const entry of aggregates.values()) {
    console.warn(JSON.stringify({
      ts: now,
      security: true,
      event: entry.event,
      aggregated: true,
      count: entry.count,
      ...entry.sample,
    }));
  }
  aggregates.clear();
}

const flushTimer = setInterval(flushAggregates, AGGREGATION_WINDOW_MS);
flushTimer.unref();

/**
 * Emit a structured, redacted security event log. High-volume abuse events
 * (such as rate_limited and 429 storms) are aggregated over 60-second windows
 * so attackers cannot generate unlimited billable log volume.
 * @param {string} event
 * @param {Record<string, unknown>} [details]
 */
export function logSecurityEvent(event, details = {}) {
  if (process.env.NODE_ENV === 'test' && !process.env.AFTERFRAME_SECURITY_LOG_TESTS) return;
  /** @type {Record<string, unknown>} */
  const clean = {};
  for (const [k, v] of Object.entries(details)) {
    if (k === 'ip') {
      clean.ipHash = hashClientIp(String(v || ''));
      continue;
    }
    const safe = sanitizeValue(k, v);
    if (safe !== undefined) clean[k] = safe;
  }
  if (AGGREGATED_EVENTS.has(event)) {
    const key = `${event}:${clean.scope || clean.path || 'default'}`;
    const existing = aggregates.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    if (aggregates.size >= MAX_AGGREGATE_KEYS) {
      const overflowKey = `${event}:_overflow`;
      const overflow = aggregates.get(overflowKey);
      if (overflow) {
        overflow.count += 1;
      } else {
        aggregates.set(overflowKey, { event, count: 1, sample: { path: clean.scope || clean.path || '_overflow' }, firstAt: Date.now() });
      }
      return;
    }
    aggregates.set(key, { event, count: 1, sample: clean, firstAt: Date.now() });
    return;
  }
  console.warn(JSON.stringify({
    ts: new Date().toISOString(),
    security: true,
    event,
    ...clean,
  }));
}
