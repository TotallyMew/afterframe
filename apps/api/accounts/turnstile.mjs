import { readTextWithLimit } from '../http-client.mjs';
import { publicOrigin } from '../http-settings.mjs';
import { logSecurityEvent } from '../security-log.mjs';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_TOKEN_LENGTH = 2048;

export function turnstileSiteKey() {
  return process.env.TURNSTILE_SITE_KEY?.trim() || '';
}

export function turnstileEnabled() {
  return Boolean(process.env.TURNSTILE_SECRET_KEY?.trim());
}

function allowedHostnames() {
  const configured = (process.env.TURNSTILE_HOSTNAMES || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
  if (configured.length) return new Set(configured);
  if (publicOrigin) return new Set([publicOrigin.hostname.toLowerCase()]);
  return null;
}

/**
 * Verify a Cloudflare Turnstile response token server-side.
 * Fails closed whenever TURNSTILE_SECRET_KEY is configured.
 * Enforces success === true, expected action binding, and strict hostname allowlist
 * (TURNSTILE_HOSTNAMES or AFTERFRAME_ORIGIN hostname when configured).
 * @param {unknown} token
 * @param {string} [remoteIp]
 * @param {{ fetcher?: typeof fetch; expectedAction?: string }} [options]
 * @returns {Promise<{ ok: boolean; skipped?: boolean; error?: string }>}
 */
export async function verifyTurnstile(token, remoteIp = '', { fetcher = fetch, expectedAction = '' } = {}) {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return { ok: true, skipped: true };
  if (typeof token !== 'string' || !token.trim() || token.length > MAX_TOKEN_LENGTH) {
    logSecurityEvent('turnstile_rejected', { reason: 'missing_token', ip: remoteIp });
    return { ok: false, error: 'Complete the verification check and try again.' };
  }
  const params = new URLSearchParams({ secret, response: token.trim() });
  if (remoteIp && remoteIp !== 'local') params.set('remoteip', remoteIp);
  try {
    const response = await fetcher(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: params.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      logSecurityEvent('turnstile_rejected', { reason: 'upstream_status', status: response.status, ip: remoteIp });
      return { ok: false, error: 'Verification service is temporarily unavailable. Try again shortly.' };
    }
    const text = await readTextWithLimit(response, 16 * 1024);
    const data = JSON.parse(text);
    if (!data || data.success !== true) {
      logSecurityEvent('turnstile_rejected', { reason: 'failed', codes: Array.isArray(data?.['error-codes']) ? data['error-codes'].slice(0, 4) : [], ip: remoteIp });
      return { ok: false, error: 'Verification failed. Refresh the check and try again.' };
    }
    if (expectedAction && data.action !== expectedAction) {
      logSecurityEvent('turnstile_rejected', { reason: 'action_mismatch', ip: remoteIp });
      return { ok: false, error: 'Verification token does not match this action.' };
    }
    const hostnames = allowedHostnames();
    if (hostnames) {
      const actualHost = typeof data.hostname === 'string' ? data.hostname.trim().toLowerCase() : '';
      if (!actualHost || !hostnames.has(actualHost)) {
        logSecurityEvent('turnstile_rejected', { reason: 'hostname_mismatch', ip: remoteIp });
        return { ok: false, error: 'Verification token does not match this site.' };
      }
    }
    return { ok: true };
  } catch {
    logSecurityEvent('turnstile_rejected', { reason: 'network_error', ip: remoteIp });
    return { ok: false, error: 'Verification service is temporarily unavailable. Try again shortly.' };
  }
}
