import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { comicChapterIdPattern, comicIdPattern } from '@afterframe/shared/comic-ids';
import { preferenceDefaults } from '@afterframe/shared/playback';
import { hasUnwatchedRelease, isSpecialEpisodeKey, ratingOnTen, watchStatuses, watchStatus } from '@afterframe/shared/library';
import { isPrivateIp, publicOrigin } from '../http-settings.mjs';
import { logSecurityEvent } from '../security-log.mjs';
import { openAccountStorage } from './account-storage.mjs';
import { verifyTurnstile } from './turnstile.mjs';

const db = await openAccountStorage();
export const accountStorageHealth = db.health;
export const closeAccountStorage = () => db.close();

/** @type {(password: string, salt: string, keylen: number, options: import('node:crypto').ScryptOptions) => Promise<Buffer>} */
const hashPassword = /** @type {any} */ (promisify(scrypt));
const work = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 ** 2 };
const guestSalt = randomBytes(24).toString('hex');
const legacyCookie = 'afterframe_session';
const cookie = process.env.AFTERFRAME_ORIGIN ? '__Host-afterframe_session' : legacyCookie;
const maxAge = 30 * 24 * 60 * 60;
const cookieFlags = `Path=/; HttpOnly; SameSite=Strict${process.env.AFTERFRAME_ORIGIN ? '; Secure' : ''}`;
const maxConcurrentHashes = 2;
const maxQueuedHashes = 16;
const maxQueuedHashesPerIp = 2;
const maxSessionsPerAccount = 20;
const maxLibraryRowsPerAccount = 25_000;
const maxLibraryBytesPerAccount = 10 * 1024 * 1024;
const maxPlaybackVersionsPerAccount = 30_000;
const recoveryCodeTtlMs = 180 * 24 * 60 * 60 * 1000;
const maxFollowedSeriesPerAccount = 150;
const maxNotificationsPerAccount = 200;
const readNotificationRetentionMs = 90 * 24 * 60 * 60 * 1000;
const followStatusPriority = { watching: 0, completed: 1, hold: 2, planned: 3 };
let activeHashes = 0;
const hashQueue = [];
const queuedHashesByIp = new Map();
const attempts = new Map();
const MAX_ATTEMPT_KEYS = 10_000;
let signupDay = '';
let dailySignups = 0;

function maxRowBytesForKind(kind) {
  return ['saved', 'reading', 'rewatches'].includes(kind) ? 65_536 : 16_384;
}

function minimalWatchedItem(item) {
  return {
    key: item.key,
    type: item.type,
    title: item.title,
    ...(Number.isSafeInteger(item.id) ? { id: item.id } : {}),
    ...(item.year ? { year: item.year } : {}),
    ...(item.poster ? { poster: item.poster } : {}),
    ...(item.originalLanguage ? { originalLanguage: item.originalLanguage } : {}),
    ...(Array.isArray(item.genreIds) ? { genreIds: item.genreIds } : {}),
    ...(Array.isArray(item.originCountries) ? { originCountries: item.originCountries } : {}),
    ...(Number.isSafeInteger(item.totalEpisodes) ? { totalEpisodes: item.totalEpisodes } : {}),
  };
}

function safeTimestamp(value, fallback, ceiling) {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(Math.max(0, numeric), ceiling);
}

export function clientAddress(request) {
  const remote = request.socket?.remoteAddress || 'local';
  const trustProxy = Boolean(process.env.AFTERFRAME_ORIGIN || process.env.AFTERFRAME_TRUST_PROXY || process.env.AFTERFRAME_WEB_PORT);
  if (trustProxy && (remote === 'local' || isPrivateIp(remote))) {
    const forwarded = request.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      const parts = forwarded.split(',').map(part => part.trim()).filter(Boolean);
      const hops = Math.max(1, Number(process.env.AFTERFRAME_TRUST_PROXY_HOPS) || 1);
      if (parts.length) return parts[Math.max(0, parts.length - hops)];
    }
  }
  return remote;
}

async function derivePasswordHash(password, salt, ip = 'unknown') {
  if (activeHashes >= maxConcurrentHashes) {
    const ipQueued = queuedHashesByIp.get(ip) || 0;
    if (hashQueue.length >= maxQueuedHashes || ipQueued >= maxQueuedHashesPerIp) return null;
    queuedHashesByIp.set(ip, ipQueued + 1);
    try {
      await new Promise(resolve => hashQueue.push(resolve));
    } finally {
      const nextCount = (queuedHashesByIp.get(ip) || 1) - 1;
      if (nextCount <= 0) queuedHashesByIp.delete(ip);
      else queuedHashesByIp.set(ip, nextCount);
    }
  }
  activeHashes++;
  try {
    return await hashPassword(password, salt, 64, work);
  } finally {
    activeHashes--;
    hashQueue.shift()?.();
  }
}

const ALLOWED_AVATAR_COLORS = new Set(['ember', 'gold', 'sage', 'steel', 'slate']);
const sessionTouchIntervalMs = 60 * 60 * 1000;
const sessionCookieRefreshThresholdMs = 24 * 60 * 60 * 1000;

function parseSessionDevice(request) {
  const ua = typeof request?.headers?.['user-agent'] === 'string' ? request.headers['user-agent'].slice(0, 300) : '';
  if (!ua) return 'Browser session';
  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  let os = '';
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Macintosh|Mac OS X/i.test(ua)) os = 'macOS';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Linux/i.test(ua)) os = 'Linux';
  return os ? `${browser} on ${os}` : browser;
}

const accountByName = db.prepare('SELECT * FROM accounts WHERE username = ?', 'SELECT * FROM accounts WHERE lower(username) = lower(?)');
const accountById = db.prepare('SELECT * FROM accounts WHERE id = ?');
const addAccount = db.prepare('INSERT INTO accounts (username, salt, password_hash, created_at, avatar_color) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id');
const addSession = db.prepare('INSERT INTO sessions (token_hash, account_id, expires, id, created_at, last_seen, device) VALUES (?, ?, ?, ?, ?, ?, ?)');
const touchSession = db.prepare('UPDATE sessions SET last_seen = ?, expires = ? WHERE token_hash = ?');
const listAccountSessions = db.prepare('SELECT id, device, created_at, last_seen, expires, token_hash FROM sessions WHERE account_id = ? AND expires > ? ORDER BY COALESCE(last_seen, created_at, 0) DESC');
const countAccountSessions = db.prepare('SELECT COUNT(*) AS total FROM sessions WHERE account_id = ? AND expires > ?');
const removeSessionById = db.prepare('DELETE FROM sessions WHERE account_id = ? AND id = ?');
const updateAccountProfile = db.prepare('UPDATE accounts SET display_name = ?, avatar_color = ? WHERE id = ?');
const updateAccountUsername = db.prepare('UPDATE accounts SET username = ? WHERE id = ?');
const getRecoveryMeta = db.prepare('SELECT expires FROM recovery_codes WHERE account_id = ?');
const clearAccountLibraryAll = db.prepare('DELETE FROM library WHERE account_id = ?');
const clearAccountLibraryKeepPrefs = db.prepare("DELETE FROM library WHERE account_id = ? AND kind <> 'preferences'");
const clearAccountVersionsAll = db.prepare('DELETE FROM playback_versions WHERE account_id = ?');
const clearAccountVersionsKeepPrefs = db.prepare("DELETE FROM playback_versions WHERE account_id = ? AND kind <> 'preferences'");
const pruneSessions = db.prepare(
  `DELETE FROM sessions WHERE account_id = ? AND token_hash NOT IN (
    SELECT token_hash FROM sessions WHERE account_id = ? ORDER BY expires DESC LIMIT ?
  )`);
const removeSession = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
const removeAccountSessions = db.prepare('DELETE FROM sessions WHERE account_id = ?');
const removeOtherSessions = db.prepare('DELETE FROM sessions WHERE account_id = ? AND token_hash <> ?');
const updatePassword = db.prepare('UPDATE accounts SET salt = ?, password_hash = ? WHERE id = ?');
const deleteAccountRow = db.prepare('DELETE FROM accounts WHERE id = ?');
const createRecovery = db.prepare('INSERT INTO recovery_codes (account_id, code_hash, expires) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET code_hash = excluded.code_hash, expires = excluded.expires');
const hasRecovery = db.prepare('SELECT 1 AS ok FROM recovery_codes WHERE account_id = ? AND code_hash = ? AND (expires IS NULL OR expires > ?)');
const consumeRecovery = db.prepare('DELETE FROM recovery_codes WHERE account_id = ? AND code_hash = ? AND (expires IS NULL OR expires > ?)');
const deleteRecovery = db.prepare('DELETE FROM recovery_codes WHERE account_id = ?');
const expireSessions = db.prepare('DELETE FROM sessions WHERE expires <= ?');
const sessionSql = `SELECT accounts.id, accounts.username, accounts.created_at, accounts.display_name, accounts.avatar_color,
    sessions.id AS session_id, sessions.expires AS session_expires, sessions.last_seen AS session_last_seen
   FROM sessions JOIN accounts ON accounts.id = sessions.account_id
   WHERE token_hash = ? AND expires > ?`;
const sessionAccount = db.prepare(sessionSql);
const listLibrary = db.prepare('SELECT kind, key, value FROM library WHERE account_id = ? ORDER BY rowid',
  'SELECT kind, key, value, sequence FROM library WHERE account_id = ?');
const libraryUsage = db.prepare('SELECT total, bytes FROM library_usage WHERE account_id = ?');
// Only a bounded set of per-kind counters is read on a refresh. Existing
// libraries begin at revision zero and participate in sync on their first edit.
const libraryKinds = ['saved', 'progress', 'reading', 'ratings', 'skips', 'subtitles', 'watched', 'preferences', 'history', 'notifications', 'folders', 'notes', 'rewatches', 'smartFolders'];
const listBuckets = db.prepare(
  'SELECT kind, key, value FROM library WHERE account_id = ? AND kind IN (SELECT value FROM json_each(?)) ORDER BY rowid',
  'SELECT kind, key, value, sequence FROM library WHERE account_id = ? AND kind IN (SELECT jsonb_array_elements_text(?::jsonb))');
function accountSummarySql(aggregate) {
  // Resolve the session and its counters in one snapshot. Other endpoints
  // still use just sessionSql and never pay for library metadata.
  return `SELECT s.*, u.total, u.bytes, r.account_id AS recovery_id, r.expires,
    (SELECT ${aggregate}(kind, revision) FROM library_revisions WHERE account_id = s.id) AS revisions,
    (SELECT COUNT(*) FROM sessions WHERE account_id = s.id AND expires > ?) AS session_count
    FROM (${sessionSql}) s
    LEFT JOIN library_usage u ON u.account_id = s.id
    LEFT JOIN recovery_codes r ON r.account_id = s.id`;
}
const accountSummary = db.prepare(accountSummarySql('json_group_object'), accountSummarySql('json_object_agg'));
const prunePlaybackVersions = db.prepare(
  'DELETE FROM playback_versions WHERE rowid IN (SELECT rowid FROM playback_versions WHERE account_id = ? ORDER BY updated DESC LIMIT -1 OFFSET ?)',
  'DELETE FROM playback_versions WHERE ctid IN (SELECT ctid FROM playback_versions WHERE account_id = ? ORDER BY updated DESC OFFSET ?)');
// An identical retry must still advance conflict protection, but rewriting the
// library row would also fire quota and section-revision triggers needlessly.
const updateChangedEntry = `ON CONFLICT (account_id, kind, key) DO UPDATE SET value = excluded.value
  WHERE library.value <> excluded.value`;
const setEntry = db.prepare(`INSERT INTO library (account_id, kind, key, value) VALUES (?, ?, ?, ?) ${updateChangedEntry}`);
const removeEntry = db.prepare('DELETE FROM library WHERE account_id = ? AND kind = ? AND key = ?');
const getEntry = db.prepare('SELECT value FROM library WHERE account_id = ? AND kind = ? AND key = ?');
// Start with the requested keys so a deleted entry still returns its revision.
function revisionSql(keys, withUsage = false) {
  return `WITH wanted(kind, key) AS (${keys})
    SELECT w.kind, w.key, l.value, v.updated${withUsage ? ', u.total, u.bytes' : ''} FROM wanted w
    LEFT JOIN library l ON l.account_id = ? AND l.kind = w.kind AND l.key = w.key
    LEFT JOIN playback_versions v ON v.account_id = ? AND v.kind = w.kind AND v.key = w.key
    ${withUsage ? 'LEFT JOIN library_usage u ON u.account_id = ?' : ''}`;
}
// Single edits and paired checkpoints return at most two rows. Keep counters
// out of large import batches, where repeating them would waste bandwidth.
const singleRevision = db.prepare(revisionSql('VALUES (?, ?)', true));
const playbackRevisions = db.prepare(revisionSql("VALUES ('progress', ?), ('history', ?)", true));
const importRevisions = db.prepare(
  revisionSql("SELECT json_extract(value, '$.kind'), json_extract(value, '$.key') FROM json_each(?)"),
  revisionSql('SELECT kind, key FROM jsonb_to_recordset(?::jsonb) AS entries(kind text, key text)'));
const clearKindEntries = db.prepare('DELETE FROM library WHERE account_id = ? AND kind = ?');
const clearKindVersions = db.prepare('DELETE FROM playback_versions WHERE account_id = ? AND kind = ?');
const listAccountNotifications = db.prepare("SELECT key, value FROM library WHERE account_id = ? AND kind = 'notifications'");
const markAllNotificationsRead = db.prepare(
  `UPDATE library SET value = json_set(value, '$.read', json('true'))
   WHERE account_id = ? AND kind = 'notifications' AND json_extract(value, '$.read') IS NOT 1`,
  `UPDATE library SET value = (value::jsonb || '{"read":true}'::jsonb)::text
   WHERE account_id = ? AND kind = 'notifications' AND COALESCE((value::jsonb->>'read')::boolean, false) = false`);
const clearReadNotifications = db.prepare(
  `DELETE FROM library WHERE account_id = ? AND kind = 'notifications' AND json_extract(value, '$.read') = 1`,
  `DELETE FROM library WHERE account_id = ? AND kind = 'notifications' AND COALESCE((value::jsonb->>'read')::boolean, false) = true`);
const getVersion = db.prepare('SELECT updated FROM playback_versions WHERE account_id = ? AND kind = ? AND key = ?');
const advanceVersion = `ON CONFLICT (account_id, kind, key) DO UPDATE SET updated = excluded.updated
  WHERE playback_versions.updated < excluded.updated`;
const setVersion = db.prepare(`INSERT INTO playback_versions VALUES (?, ?, ?, ?) ${advanceVersion}`);
const setImportEntries = db.prepare(
  `INSERT INTO library (account_id, kind, key, value)
   SELECT ?, json_extract(value, '$.kind'), json_extract(value, '$.key'), json_extract(value, '$.serialized')
   FROM json_each(?) WHERE true
   ${updateChangedEntry}`,
  `INSERT INTO library (account_id, kind, key, value)
   SELECT ?, kind, key, serialized FROM jsonb_to_recordset(?::jsonb) AS entries(kind text, key text, serialized text)
   ${updateChangedEntry}`);
const setImportVersions = db.prepare(
  `INSERT INTO playback_versions (account_id, kind, key, updated)
   SELECT ?, json_extract(value, '$.kind'), json_extract(value, '$.key'), json_extract(value, '$.version')
   FROM json_each(?) WHERE true
   ${advanceVersion}`,
  `INSERT INTO playback_versions (account_id, kind, key, updated)
   SELECT ?, kind, key, version FROM jsonb_to_recordset(?::jsonb) AS entries(kind text, key text, version bigint)
   ${advanceVersion}`);
const setWatchedEpisodes = db.prepare(
  `INSERT INTO library (account_id, kind, key, value)
   SELECT ?, 'watched', value, ? FROM json_each(?) WHERE true ON CONFLICT DO NOTHING`,
  `INSERT INTO library (account_id, kind, key, value)
   SELECT ?, 'watched', key, ? FROM jsonb_array_elements_text(?::jsonb) AS episodes(key) ON CONFLICT DO NOTHING`);
const clearEpisodeProgress = db.prepare(
  `DELETE FROM library WHERE account_id = ? AND kind = 'progress' AND key IN (SELECT value FROM json_each(?))`,
  `DELETE FROM library WHERE account_id = ? AND kind = 'progress' AND key IN (SELECT jsonb_array_elements_text(?::jsonb))`);
const setEpisodeVersions = db.prepare(
  `INSERT INTO playback_versions (account_id, kind, key, updated)
   SELECT ?, kinds.column1, episodes.value, ? FROM json_each(?) AS episodes CROSS JOIN (VALUES ('watched'), ('progress')) AS kinds
   WHERE true ${advanceVersion}`,
  `INSERT INTO playback_versions (account_id, kind, key, updated)
   SELECT ?, kinds.kind, episodes.key, ? FROM jsonb_array_elements_text(?::jsonb) AS episodes(key)
   CROSS JOIN (VALUES ('watched'), ('progress')) AS kinds(kind)
   ${advanceVersion}`);
const followedSeries = db.prepare(`SELECT account_id, value FROM library WHERE kind = 'saved' AND json_extract(value, '$.type') = 'tv'`,
  `SELECT account_id, value FROM library WHERE kind = 'saved' AND value::jsonb->>'type' = 'tv'`);
const followedComics = db.prepare(
  `SELECT s.account_id, s.value, r.value AS reading_value
   FROM library s
   LEFT JOIN library r ON r.account_id = s.account_id AND r.kind = 'reading' AND r.key = s.key
   WHERE s.kind = 'saved' AND json_extract(s.value, '$.type') = 'comic'`,
  `SELECT s.account_id, s.value, r.value AS reading_value
   FROM library s
   LEFT JOIN library r ON r.account_id = s.account_id AND r.kind = 'reading' AND r.key = s.key
   WHERE s.kind = 'saved' AND s.value::jsonb->>'type' = 'comic'`);
const getReleaseSnapshot = db.prepare('SELECT value FROM release_snapshots WHERE series_id = ?');
const listReleaseSnapshots = db.prepare(
  'SELECT series_id, value FROM release_snapshots WHERE series_id IN (SELECT value FROM json_each(?))',
  'SELECT series_id, value FROM release_snapshots WHERE series_id IN (SELECT jsonb_array_elements_text(?::jsonb)::bigint)');
const watchedEither = db.prepare("SELECT 1 AS seen FROM library WHERE account_id = ? AND kind = 'watched' AND key IN (?, ?) LIMIT 1");
const claimLane = db.prepare(`INSERT INTO release_schedule (lane, last_key, next_at) VALUES (?, '', ?)
  ON CONFLICT(lane) DO UPDATE SET next_at = excluded.next_at
  WHERE release_schedule.next_at <= ? RETURNING last_key`);
const advanceLane = db.prepare('UPDATE release_schedule SET last_key = ? WHERE lane = ?');
// This lane has no rotating key. Its conditional upsert is the entire claim.
export async function claimMetadataTrim(now = Date.now()) {
  return Boolean(await claimLane.get('metadata-trim', now + 3600000, now));
}
const finishRelease = db.prepare(`INSERT INTO afterframe_jobs VALUES ('releases', ?)
  ON CONFLICT(name) DO UPDATE SET completed_at = excluded.completed_at`);
const lastJobs = db.prepare("SELECT name, completed_at FROM afterframe_jobs WHERE name IN ('releases', 'backup')");
export const completeReleaseJob = () => finishRelease.run(Date.now());
export async function scheduledJobStatus(now = Date.now()) {
  const rows = await lastJobs.all();
  const fresh = (name, minutes) => rows.some(row => row.name === name && now - Number(row.completed_at) <= minutes * 60000);
  return { releases: fresh('releases', 50), backup: fresh('backup', 26 * 60) };
}

// Select under a short row lock. Network requests happen only after commit.
// Keyset rotation also works when titles are inserted or removed between jobs.
export async function claimReleaseBatch(lane, keys, size, now = Date.now(), interval = 10 * 60000) {
  if (!keys.length) return [];
  return db.transaction(async () => {
    const row = await claimLane.get(lane, now + interval, now);
    if (!row) return [];
    const start = keys.findIndex(key => key > row.last_key);
    const offset = Math.max(start, 0);
    const batch = keys.slice(offset, offset + size);
    await advanceLane.run(String(batch.at(-1)), lane);
    return batch;
  });
}
const setReleaseSnapshot = db.prepare('INSERT INTO release_snapshots VALUES (?, ?) ON CONFLICT(series_id) DO UPDATE SET value = excluded.value');
const addNotification = db.prepare(`INSERT INTO library (account_id, kind, key, value)
  VALUES (?, 'notifications', ?, ?) ON CONFLICT DO NOTHING`);
const readProviderCredential = db.prepare('SELECT credential FROM provider_credentials WHERE provider = ?');
const writeProviderCredential = db.prepare(`INSERT INTO provider_credentials (provider, credential) VALUES (?, ?)
  ON CONFLICT (provider) DO UPDATE SET credential = excluded.credential`);

export async function providerCredential(provider) {
  return (await readProviderCredential.get(provider))?.credential;
}

export function saveProviderCredential(provider, credential) {
  return writeProviderCredential.run(provider, credential);
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function sessionToken(request) {
  const header = request.headers.cookie;
  if (typeof header !== 'string' || !header) return undefined;
  const hostCookie = /(?:^|;\s*)__Host-afterframe_session=([a-f0-9]{64})(?:;|$)/.exec(header)?.[1];
  if (hostCookie || publicOrigin) return hostCookie;
  return /(?:^|;\s*)afterframe_session=([a-f0-9]{64})(?:;|$)/.exec(header)?.[1];
}

async function sessionRow(request, response, withSummary = false) {
  const token = sessionToken(request);
  if (!token) return null;
  const now = Date.now();
  const tokenHash = hashToken(token);
  const row = withSummary
    ? await accountSummary.get(now, tokenHash, now)
    : await sessionAccount.get(tokenHash, now);
  if (!row) return null;
  const lastSeen = Number(row.session_last_seen) || 0;
  const currentExpires = Number(row.session_expires) || 0;
  if (now - lastSeen >= sessionTouchIntervalMs) {
    const nextExpires = now + maxAge * 1000;
    await touchSession.run(now, nextExpires, tokenHash);
    if (response && typeof response.setHeader === 'function' && nextExpires - currentExpires >= sessionCookieRefreshThresholdMs) {
      response.setHeader('Set-Cookie', `${cookie}=${token}; ${cookieFlags}; Max-Age=${maxAge}`);
    }
  }
  return row;
}

export async function currentAccount(request, response = null) {
  const row = await sessionRow(request, response);
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || null,
    avatarColor: ALLOWED_AVATAR_COLORS.has(row.avatar_color) ? row.avatar_color : 'ember',
    createdAt: row.created_at != null ? Number(row.created_at) : null,
    sessionId: row.session_id || null,
  };
}

async function buildAccountPayload(accountRow, summary = null) {
  const now = Date.now();
  const [usage, recovery, sessionsCount] = summary ? [
    summary,
    summary.recovery_id == null ? null : summary,
    { total: summary.session_count },
  ] : await Promise.all([
    libraryUsage.get(accountRow.id),
    getRecoveryMeta.get(accountRow.id),
    countAccountSessions.get(accountRow.id, now),
  ]);
  const recoveryExpiresAt = recovery?.expires != null ? Number(recovery.expires) : null;
  const recoveryActive = Boolean(recovery && (recoveryExpiresAt === null || recoveryExpiresAt > now));
  const rawDisplay = accountRow.displayName ?? accountRow.display_name ?? null;
  const rawAvatar = accountRow.avatarColor ?? accountRow.avatar_color;
  const rawCreated = accountRow.createdAt ?? accountRow.created_at;
  return {
    id: accountRow.id,
    username: accountRow.username,
    displayName: rawDisplay || null,
    avatarColor: ALLOWED_AVATAR_COLORS.has(rawAvatar) ? rawAvatar : 'ember',
    createdAt: rawCreated != null ? Number(rawCreated) : null,
    recoveryCode: {
      active: recoveryActive,
      expiresAt: recoveryActive ? recoveryExpiresAt : null,
    },
    sessionCount: Math.max(1, Number(sessionsCount?.total || 1)),
    storage: {
      rows: Number(usage?.total || 0),
      maxRows: maxLibraryRowsPerAccount,
      bytes: Number(usage?.bytes || 0),
      maxBytes: maxLibraryBytesPerAccount,
    },
  };
}

export async function readLibrary(id, kinds = libraryKinds) {
  const result = Object.fromEntries(kinds.map(kind => [kind, Object.create(null)]));
  if (!kinds.length) return result;
  // PostgreSQL can spill several MB per read when sorting wide JSON rows.
  // The driver already materializes the array, so sort its references in place.
  const rows = kinds === libraryKinds ? await listLibrary.all(id) : await listBuckets.all(id, JSON.stringify(kinds));
  if (rows[0]?.sequence != null) rows.sort((a, b) => Number(a.sequence) - Number(b.sequence));
  for (const row of rows) {
    if (Object.hasOwn(result, row.kind)) result[row.kind][row.key] = JSON.parse(row.value);
  }
  return result;
}

function sortFollowCandidates(entries) {
  return entries.sort((a, b) => {
    const aPri = followStatusPriority[a.status] ?? 9;
    const bPri = followStatusPriority[b.status] ?? 9;
    if (aPri !== bPri) return aPri - bPri;
    return b.recency - a.recency || String(a.item.key).localeCompare(String(b.item.key));
  });
}

async function pruneAccountNotifications(accountId, now = Date.now()) {
  const rows = await listAccountNotifications.all(accountId);
  if (!rows.length) return;
  const parsed = rows.map(row => {
    const value = JSON.parse(row.value);
    return { key: row.key, read: Boolean(value?.read), created: Number(value?.created) || 0 };
  });
  const expiredCutoff = now - readNotificationRetentionMs;
  const toDelete = new Set();
  for (const item of parsed) {
    if (item.read && item.created > 0 && item.created < expiredCutoff) toDelete.add(item.key);
  }
  const remaining = parsed.filter(item => !toDelete.has(item.key));
  if (remaining.length > maxNotificationsPerAccount) {
    remaining.sort((a, b) => {
      if (a.read !== b.read) return a.read ? -1 : 1;
      return a.created - b.created;
    });
    for (const item of remaining.slice(0, remaining.length - maxNotificationsPerAccount)) {
      toDelete.add(item.key);
    }
  }
  for (const key of toDelete) {
    await removeEntry.run(accountId, 'notifications', key);
  }
}

export async function releaseTargets() {
  const perAccount = new Map();
  for (const row of await followedSeries.all()) {
    const item = JSON.parse(row.value);
    const status = watchStatus(item);
    if (!Number.isSafeInteger(item.id) || item.id <= 0 || status === 'dropped') continue;
    const list = perAccount.get(row.account_id) || [];
    list.push({ item, status, recency: Number(item.updated ?? item.added ?? 0) });
    perAccount.set(row.account_id, list);
  }
  const targets = new Map();
  for (const [accountId, candidates] of perAccount) {
    for (const { item, status } of sortFollowCandidates(candidates).slice(0, maxFollowedSeriesPerAccount)) {
      if (!targets.has(item.id)) targets.set(item.id, []);
      targets.get(item.id).push({ accountId, title: item.title, watchKey: item.key, completed: status === 'completed' });
    }
  }
  return targets;
}

async function isEpisodeAlreadyWatched(accountId, watchKey, season, episode) {
  if (!Number.isSafeInteger(season) || season < 1 || !Number.isSafeInteger(episode) || episode < 1) return false;
  const suffix = `s${season}e${episode}`;
  return Boolean(await watchedEither.get(accountId, `${watchKey}/cinesrc-${suffix}`, `${watchKey}/${suffix}`));
}

function tvNotificationCategory(preference) {
  if (preference === 'notifySeasonSchedules') return 'announcement';
  if (preference === 'notifySeasonStarts') return 'premiere';
  return 'episode';
}

async function storeAccountReleaseEvents(seriesId, follower, events, index = 0, addedAny = false) {
  if (index >= events.length) {
    if (addedAny) await pruneAccountNotifications(follower.accountId);
    return;
  }
  const { key, message, preference, source, season, episode } = events[index];
  const pref = await getEntry.get(follower.accountId, 'preferences', preference);
  let added = false;
  if (pref?.value !== 'false') {
    const watchKey = follower.watchKey ?? `tv-${seriesId}`;
    const alreadyWatched = preference === 'notifyEpisodes' && await isEpisodeAlreadyWatched(follower.accountId, watchKey, season, episode);
    if (!alreadyWatched) {
      const payload = JSON.stringify({
        kind: 'tv',
        category: tvNotificationCategory(preference),
        seriesId,
        ...(Number.isSafeInteger(season) && season > 0 ? { season } : {}),
        ...(Number.isSafeInteger(episode) && episode > 0 ? { episode } : {}),
        title: follower.title,
        message,
        ...(source ? { source } : {}),
        created: Date.now(),
        read: false,
      });
      const result = await addNotification.run(follower.accountId, key, payload);
      added = Boolean(result?.changes);
    }
  }
  return storeAccountReleaseEvents(seriesId, follower, events, index + 1, addedAny || added);
}

async function reopenFollowedSeries(follower, saved, lastEpisode) {
  if (saved.type !== 'tv' || saved.watchStatus !== 'completed' || !lastEpisode) return;
  if (!hasUnwatchedRelease(saved, {}, lastEpisode)) return;
  if (await isEpisodeAlreadyWatched(follower.accountId, saved.key, lastEpisode.season_number, lastEpisode.episode_number)) return;
  const next = { ...saved, watchStatus: 'watching' };
  delete next.completedAt;
  const version = await getVersion.get(follower.accountId, 'saved', saved.key);
  const updated = Math.max(Date.now(), Number(version?.updated ?? 0) + 1);
  await setEntry.run(follower.accountId, 'saved', saved.key, JSON.stringify(next));
  await setVersion.run(follower.accountId, 'saved', saved.key, updated);
}

async function notifyFollowersSequentially(seriesId, sortedFollowers, events, lastEpisode, index = 0) {
  if (index >= sortedFollowers.length) return;
  const follower = sortedFollowers[index];
  await db.lockAccount(follower.accountId);
  const followed = await getEntry.get(follower.accountId, 'saved', follower.watchKey ?? `tv-${seriesId}`);
  if (followed && watchStatus(JSON.parse(followed.value)) !== 'dropped') {
    await reopenFollowedSeries(follower, JSON.parse(followed.value), lastEpisode);
    await storeAccountReleaseEvents(seriesId, follower, events);
  }
  return notifyFollowersSequentially(seriesId, sortedFollowers, events, lastEpisode, index + 1);
}

export function storeReleaseEvents(seriesId, followers, makeEvents, lastEpisode = undefined) {
  return db.transaction(async () => {
    await db.lockRelease(seriesId);
    const previous = await releaseSnapshot(seriesId);
    const { snapshot, events } = makeEvents(previous);
    if (events.length || lastEpisode) {
      const sortedFollowers = [...followers];
      sortedFollowers.sort((a, b) => a.accountId - b.accountId);
      await notifyFollowersSequentially(seriesId, sortedFollowers, events, lastEpisode);
    }
    if (snapshot && snapshot !== previous) await setReleaseSnapshot.run(seriesId, JSON.stringify(snapshot));
  });
}

export async function comicReleaseTargets() {
  const perAccount = new Map();
  for (const row of await followedComics.all()) {
    const item = JSON.parse(row.value);
    const status = watchStatus(item);
    if (typeof item?.id !== 'string' || !item.id || status === 'dropped') continue;
    const reading = row.reading_value ? JSON.parse(row.reading_value) : null;
    const language = 'en';
    const list = perAccount.get(row.account_id) || [];
    list.push({ item, status, language, recency: Number(reading?.updated ?? item.updated ?? item.added ?? 0) });
    perAccount.set(row.account_id, list);
  }
  const targets = new Map();
  for (const [accountId, candidates] of perAccount) {
    for (const { item, language } of sortFollowCandidates(candidates).slice(0, maxFollowedSeriesPerAccount)) {
      const targetKey = `${item.id}:${language}`;
      if (!targets.has(targetKey)) targets.set(targetKey, { comicId: item.id, language, followers: [] });
      targets.get(targetKey).followers.push({ accountId, title: item.title, watchKey: item.key });
    }
  }
  return targets;
}

export function comicSnapshotKey(comicId, language) {
  const hex = createHash('sha256').update(`comic:${comicId}:${language}`).digest('hex').slice(0, 12);
  return -Math.max(1, Number.parseInt(hex, 16));
}

function isComicChapterAlreadyRead(reading, ev) {
  if (!reading) return false;
  if (ev.chapterId && reading.chapter === ev.chapterId) return true;
  return Number.isFinite(ev.chapterNumber) && Number.isFinite(reading.chapterNumber) && reading.chapterNumber >= ev.chapterNumber;
}

export function storeComicReleaseEvents(comicId, language, followers, makeEvents) {
  const snapId = comicSnapshotKey(comicId, language);
  return db.transaction(async () => {
    await db.lockRelease(snapId);
    const previous = await releaseSnapshot(snapId);
    const { snapshot, events } = makeEvents(previous);
    if (events.length) {
      const sortedFollowers = [...followers].sort((a, b) => a.accountId - b.accountId);
      for (const follower of sortedFollowers) {
        await db.lockAccount(follower.accountId);
        const followed = await getEntry.get(follower.accountId, 'saved', follower.watchKey);
        if (!followed || watchStatus(JSON.parse(followed.value)) === 'dropped') continue;
        const pref = await getEntry.get(follower.accountId, 'preferences', 'notifyMangaChapters');
        if (pref?.value === 'false') continue;
        const readingRow = await getEntry.get(follower.accountId, 'reading', follower.watchKey);
        const reading = readingRow ? JSON.parse(readingRow.value) : null;
        let addedAny = false;
        for (const ev of events) {
          if (isComicChapterAlreadyRead(reading, ev)) continue;
          const payload = JSON.stringify({
            kind: 'comic',
            comicId,
            seriesId: 0,
            ...(ev.chapterId ? { chapterId: ev.chapterId } : {}),
            ...(Number.isFinite(ev.chapterNumber) ? { chapterNumber: ev.chapterNumber } : {}),
            title: follower.title,
            message: ev.message,
            created: Date.now(),
            read: false,
          });
          const result = await addNotification.run(follower.accountId, ev.key, payload);
          if (result?.changes) addedAny = true;
        }
        if (addedAny) await pruneAccountNotifications(follower.accountId);
      }
    }
    if (snapshot && snapshot !== previous) await setReleaseSnapshot.run(snapId, JSON.stringify(snapshot));
  });
}

export async function releaseSnapshot(seriesId) {
  return JSON.parse((await getReleaseSnapshot.get(seriesId))?.value ?? 'null');
}

// A batch read is only a preflight. All writes still compare against the
// latest snapshot under the per-title lock.
export async function releaseSnapshots(ids) {
  if (!ids.length) return new Map();
  const rows = await listReleaseSnapshots.all(JSON.stringify(ids));
  return new Map(rows.map(row => [Number(row.series_id), JSON.parse(row.value)]));
}

// An unchanged release needs a locked recheck only for a completed
// follower who might actually need reopening.
export async function requiresReopen(followers, lastEpisode) {
  for (const follower of followers) {
    if (!follower.completed) continue;
    const key = follower.watchKey;
    if (!hasUnwatchedRelease({ key, type: 'tv', watchStatus: 'completed' }, {}, lastEpisode)) continue;
    if (!await isEpisodeAlreadyWatched(follower.accountId, key, lastEpisode.season_number, lastEpisode.episode_number)) return true;
  }
  return false;
}

function status(code, error) {
  return { code, body: { error } };
}

function cleanText(value, maxLen) {
  return typeof value === 'string' ? value.slice(0, maxLen) : undefined;
}

function sanitizeEpisodePos(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const season = Number(raw.season);
  const number = Number(raw.number);
  if (!Number.isInteger(season) || season < 0 || season > 9999 || !Number.isInteger(number) || number < 1 || number > 9999) return undefined;
  const title = cleanText(raw.title, 200);
  return { season, number, ...(title ? { title } : {}) };
}

const COMIC_STRING_FIELDS = [
  ['id', 100], ['format', 32], ['status', 32], ['lastChapter', 32],
  ['chapterCount', 32], ['latestChapter', 32], ['latestAt', 40], ['synopsis', 2000],
];

const VIDEO_STRING_FIELDS = [
  ['year', 16], ['date', 32], ['description', 2000], ['backdrop', 300],
  ['genre', 80], ['originalLanguage', 16], ['archiveId', 120], ['imdb', 24],
];

function assignBoundedStrings(target, source, specs) {
  for (const [field, maxLen] of specs) {
    if (typeof source[field] === 'string') target[field] = source[field].slice(0, maxLen);
  }
}

function sanitizeStringArray(value, maxItems, maxLen) {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, maxItems).filter(entry => typeof entry === 'string').map(entry => entry.slice(0, maxLen));
}

function sanitizeComicGenres(rawGenres) {
  if (!Array.isArray(rawGenres)) return undefined;
  return rawGenres.slice(0, 20)
    .filter(g => g && typeof g.id === 'string' && typeof g.name === 'string')
    .map(g => ({ id: g.id.slice(0, 64), name: g.name.slice(0, 64) }));
}

function sanitizeComicFields(raw, out) {
  assignBoundedStrings(out, raw, COMIC_STRING_FIELDS);
  if (Number.isSafeInteger(raw.year)) out.year = raw.year;
  if (Number.isFinite(raw.updated)) out.updated = raw.updated;
  if (raw.malId === null || Number.isSafeInteger(raw.malId)) out.malId = raw.malId;
  if (typeof raw.longStrip === 'boolean') out.longStrip = raw.longStrip;
  const genres = sanitizeComicGenres(raw.genres);
  if (genres) out.genres = genres;
  const languages = sanitizeStringArray(raw.languages, 30, 12);
  if (languages) out.languages = languages;
  const author = sanitizeStringArray(raw.author, 20, 120);
  if (author) out.author = author;
}

function sanitizeItemRating(rating) {
  if (!rating || typeof rating !== 'object' || !Number.isFinite(rating.score)) return undefined;
  return {
    score: rating.score,
    ...(Number.isFinite(rating.votes) ? { votes: rating.votes } : {}),
  };
}

function sanitizeVideoFields(raw, out) {
  assignBoundedStrings(out, raw, VIDEO_STRING_FIELDS);
  if (Number.isSafeInteger(raw.id)) out.id = raw.id;
  if (Array.isArray(raw.genreIds)) {
    out.genreIds = raw.genreIds.slice(0, 20).filter(id => Number.isSafeInteger(id) && id > 0);
  }
  if (Array.isArray(raw.originCountries)) {
    out.originCountries = raw.originCountries.slice(0, 20).filter(country => typeof country === 'string' && /^[A-Z]{2}$/.test(country));
  }
  if (Number.isFinite(raw.duration) && raw.duration >= 0) out.duration = raw.duration;
  const rating = sanitizeItemRating(raw.rating);
  if (rating) out.rating = rating;
  if (Number.isSafeInteger(raw.totalEpisodes) && raw.totalEpisodes >= 0 && raw.totalEpisodes <= 100_000) {
    out.totalEpisodes = raw.totalEpisodes;
  }
}

function sanitizeItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.key !== 'string' || typeof raw.title !== 'string' || !['movie', 'tv', 'comic'].includes(raw.type)) return null;
  const out = {
    key: raw.key.slice(0, 120),
    type: raw.type,
    title: raw.title.slice(0, 300),
  };
  if (raw.type === 'comic') sanitizeComicFields(raw, out);
  else sanitizeVideoFields(raw, out);
  if (typeof raw.poster === 'string') out.poster = raw.poster.slice(0, 300);
  if (Number.isFinite(raw.mal) && raw.mal > 0 && raw.mal <= 10) out.mal = raw.mal;
  return out;
}

function sanitizePreferenceValue(value, key) {
  if (Object.hasOwn(preferenceDefaults, key) && typeof value === 'boolean') return value;
  if (key === 'level' && Number.isFinite(value) && value >= 0 && value <= 1) return value;
  if (['muted', 'captions', 'readerGrayscale', 'readerOled'].includes(key) && typeof value === 'boolean') return value;
  if (key === 'quality' && ['', '1080', '720', '480'].includes(value)) return value;
  if (key === 'readerLayout' && ['single', 'double', 'scroll'].includes(value)) return value;
  if (key === 'readerDirection' && ['rtl', 'ltr'].includes(value)) return value;
  if (key === 'readerFit' && ['page', 'width', 'height', 'original'].includes(value)) return value;
  if (key === 'readerProgress' && ['left', 'bottom', 'right', 'off'].includes(value)) return value;
  if (key === 'readerDim' && Number.isFinite(value) && value >= 0 && value <= 60) return Math.round(value);
  if (key === 'captionSize' && ['small', 'medium', 'large'].includes(value)) return value;
  if (key === 'captionBg' && ['box', 'shadow', 'translucent'].includes(value)) return value;
  if (key === 'libraryViewMode' && ['grid', 'list'].includes(value)) return value;
  if (['subtitleLanguage', 'audioLanguage'].includes(key) && typeof value === 'string' && value.length <= 60 && !/[\x00-\x1f\x7f]/.test(value)) return value;
  return undefined;
}

function sanitizeSavedValue(value, key) {
  if (value?.key !== key || typeof value.title !== 'string' || !['movie', 'tv', 'comic'].includes(value.type)) return undefined;
  if (value.watchStatus !== undefined && (typeof value.watchStatus !== 'string' || !Object.hasOwn(watchStatuses, value.watchStatus))) return undefined;
  const item = sanitizeItem(value);
  if (!item) return undefined;
  return {
    ...item,
    ...(Number.isFinite(value.added) ? { added: value.added } : {}),
    ...(Number.isFinite(value.updated) ? { updated: value.updated } : {}),
    ...(value.watchStatus ? { watchStatus: value.watchStatus } : {}),
    ...(Number.isFinite(value.completedAt) ? { completedAt: value.completedAt } : {}),
    ...(Array.isArray(value.malEntries) && item.type !== 'comic' ? { malEntries: value.malEntries.slice(0, 1000)
      .filter(entry => entry && Number.isSafeInteger(entry.id) && entry.id > 0 && entry.id <= 999999999 && typeof entry.title === 'string'
        && Object.hasOwn(watchStatuses, entry.status) && Number.isSafeInteger(entry.watched) && entry.watched >= 0 && entry.watched <= 10000
        && Number.isSafeInteger(entry.total) && entry.total >= 0 && entry.total <= 10000 && Number.isInteger(entry.score) && entry.score >= 0 && entry.score <= 10
        && Number.isFinite(entry.updated) && entry.updated >= 0)
      .map(entry => ({ id: entry.id, title: entry.title.slice(0, 300), status: entry.status, watched: entry.watched, total: entry.total, score: entry.score,
        updated: Math.min(entry.updated, Date.now()), ...(Number.isFinite(entry.finishedAt) ? { finishedAt: Math.min(entry.finishedAt, Date.now()) } : {}),
        ...(entry.rewatching === true ? { rewatching: true } : {}) })) } : {}),
  };
}

function isValidReadingPayload(value, key) {
  const item = value?.item;
  if (item?.type !== 'comic' || item.key !== key || key !== `comic-${item.id}` || !comicIdPattern.test(item.id)) return false;
  if (typeof item.title !== 'string' || typeof value.chapter !== 'string' || !comicChapterIdPattern.test(value.chapter) || typeof value.label !== 'string') return false;
  if (!/^[a-z]{2,3}(?:-[a-z]{2,4})?$/.test(value.language)) return false;
  if (value.source !== undefined && value.source !== 'afterframe') return false;
  return Number.isInteger(value.page) && value.page >= 1 && value.page <= 10_000
    && Number.isInteger(value.listPage) && value.listPage >= 1 && value.listPage <= 200
    && Number.isFinite(value.updated);
}

function sanitizeReadingValue(value, key) {
  if (!isValidReadingPayload(value, key)) return undefined;
  const cleanItem = sanitizeItem(value.item);
  if (!cleanItem) return undefined;
  const readSeconds = Number.isFinite(value.readSeconds) && value.readSeconds >= 0 && value.readSeconds <= 10_000_000
    ? Math.round(value.readSeconds)
    : undefined;
  const pagesRead = Number.isInteger(value.pagesRead) && value.pagesRead >= 0 && value.pagesRead <= 1_000_000
    ? value.pagesRead
    : undefined;
  const chaptersRead = Number.isInteger(value.chaptersRead) && value.chaptersRead >= 0 && value.chaptersRead <= 100_000
    ? value.chaptersRead
    : undefined;
  const chapterNumber = Number.isFinite(value.chapterNumber) && value.chapterNumber >= 0 && value.chapterNumber <= 100_000
    ? Math.round(value.chapterNumber * 10_000) / 10_000
    : undefined;
  const chapterMarks = value.chapterMarks && typeof value.chapterMarks === 'object' && !Array.isArray(value.chapterMarks)
    ? Object.fromEntries(Object.entries(value.chapterMarks).slice(0, 4096).filter(([chapter, read]) =>
      /^(?:n:\d{1,6}(?:\.\d{1,4})?|id:[a-z0-9._~-]{1,160})$/i.test(chapter) && typeof read === 'boolean'))
    : undefined;
  return {
    item: cleanItem,
    chapter: value.chapter,
    label: value.label.slice(0, 120),
    page: value.page,
    language: value.language,
    listPage: value.listPage,
    updated: value.updated,
    ...(value.source ? { source: value.source } : {}),
    ...(readSeconds !== undefined ? { readSeconds } : {}),
    ...(pagesRead !== undefined ? { pagesRead } : {}),
    ...(chaptersRead !== undefined ? { chaptersRead } : {}),
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(chapterMarks ? { chapterMarks } : {}),
  };
}

const episodeRatingKeyPattern = /^tv-[1-9]\d{0,9}\/[a-z0-9._-]{1,48}$/i;

function sanitizeRatingValue(value, key) {
  const maxScore = value?.scale === 10 ? 10 : 5;
  if (!Number.isInteger(value?.score) || value.score < 1 || value.score > maxScore) return undefined;
  const isEpisodeKey = typeof key === 'string' && episodeRatingKeyPattern.test(key) && value?.item?.type === 'tv' && key.startsWith(`${value.item.key}/`);
  if (!isEpisodeKey && value.item?.key !== key) return undefined;
  if (typeof value.item?.title !== 'string' || !['movie', 'tv', 'comic'].includes(value.item.type)) return undefined;
  const cleanItem = sanitizeItem(value.item);
  if (!cleanItem) return undefined;
  return ratingOnTen({
    item: cleanItem,
    score: value.score,
    ...(value.scale === 10 ? { scale: 10 } : {}),
    ...(Number.isFinite(value.updated) ? { updated: value.updated } : {}),
  });
}

function isValidHistoryPayload(value, key) {
  if (!/^[a-f0-9-]{36}$/.test(key) || typeof value?.item?.key !== 'string' || typeof value.item.title !== 'string' || !['movie', 'tv'].includes(value.item.type)) return false;
  if (typeof value.mediaKey !== 'string' || (value.mediaKey !== value.item.key && !value.mediaKey.startsWith(`${value.item.key}/`))) return false;
  if (!Number.isFinite(value.duration) || value.duration <= 0 || value.duration > 86400) return false;
  if (!Number.isFinite(value.time) || value.time < 0 || value.time > value.duration) return false;
  if (!Number.isFinite(value.coverage) || value.coverage < 0 || value.coverage > value.duration || typeof value.completed !== 'boolean') return false;
  return Number.isSafeInteger(value.started) && value.started > 0
    && Number.isSafeInteger(value.updated) && value.started <= value.updated && value.updated <= Date.now() + 60000;
}

function sanitizeHistoryValue(value, key) {
  if (!isValidHistoryPayload(value, key)) return undefined;
  const cleanItem = sanitizeItem(value.item);
  if (!cleanItem) return undefined;
  const episode = sanitizeEpisodePos(value.episode);
  return {
    item: cleanItem,
    ...(episode ? { episode } : {}),
    mediaKey: value.mediaKey.slice(0, 145),
    started: value.started,
    updated: value.updated,
    duration: value.duration,
    time: value.time,
    coverage: value.coverage,
    completed: value.completed,
  };
}

function sanitizeWatchedValue(value, key) {
  const item = value?.item;
  if (!Number.isFinite(value?.updated) || typeof item?.key !== 'string' || typeof item.title !== 'string') return undefined;
  if (!['movie', 'tv'].includes(item.type) || (item.key !== key && !key.startsWith(`${item.key}/`))) return undefined;
  const cleanItem = sanitizeItem(item);
  if (!cleanItem) return undefined;
  return { item: cleanItem, updated: value.updated };
}

function isValidTimeRange(range) {
  return Array.isArray(range) && range.length === 2
    && Number.isFinite(range[0]) && Number.isFinite(range[1])
    && range[0] >= 0 && range[1] > range[0] && range[1] <= 86400;
}

function isValidTimeRanges(ranges) {
  return ranges === undefined || (Array.isArray(ranges) && ranges.length <= 100 && ranges.every(isValidTimeRange));
}

function sanitizeProgressValue(value) {
  if (!Number.isFinite(value?.time) || value.time < 0 || !Number.isFinite(value.duration) || value.duration <= value.time || value.duration > 86400) return undefined;
  if (!Number.isFinite(value.updated) || !isValidTimeRanges(value.ranges) || !isValidTimeRanges(value.skipped)) return undefined;
  const cleanItem = value.item ? sanitizeItem(value.item) : undefined;
  const episode = sanitizeEpisodePos(value.episode);
  const provider = cleanText(value.provider, 48);
  return {
    ...(cleanItem ? { item: cleanItem } : {}),
    ...(episode ? { episode } : {}),
    time: value.time,
    duration: value.duration,
    updated: value.updated,
    ...(Array.isArray(value.ranges) ? { ranges: value.ranges.map(([a, b]) => [a, b]) } : {}),
    ...(Array.isArray(value.skipped) ? { skipped: value.skipped.map(([a, b]) => [a, b]) } : {}),
    ...(provider ? { provider } : {}),
  };
}

const ALLOWED_FOLDER_COLORS = new Set(['ember', 'gold', 'sage', 'steel', 'slate']);

function sanitizeFolderItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length > 500) return null;
  const seen = new Set();
  const items = [];
  for (const itemKey of rawItems) {
    if (typeof itemKey !== 'string' || !/^[a-z0-9][\w.-]{0,120}$/i.test(itemKey)) return null;
    if (!seen.has(itemKey)) { seen.add(itemKey); items.push(itemKey); }
  }
  return items;
}

function sanitizeFolderValue(value, key) {
  const name = typeof value?.name === 'string' ? value.name.trim() : '';
  const color = value?.color === undefined ? 'ember' : value.color;
  if (value?.id !== key || !name || name.length > 50 || /[\x00-\x1f\x7f]/.test(name)) return undefined;
  if (!ALLOWED_FOLDER_COLORS.has(color) || !Number.isFinite(value?.created) || !Number.isFinite(value?.updated)) return undefined;
  const items = sanitizeFolderItems(value.items);
  if (!items) return undefined;
  return {
    id: key, name, color, items, created: value.created, updated: value.updated,
    ...(value.ranked === true ? { ranked: true } : {}),
  };
}

function sanitizeNoteValue(value, key) {
  const text = typeof value?.text === 'string' ? value.text.trim() : '';
  const title = typeof value?.title === 'string' ? value.title.trim() : '';
  if (!text || text.length > 2000 || !title || title.length > 300 || !Number.isFinite(value?.updated)) return undefined;
  return {
    key,
    title,
    text,
    ...(value.spoiler === true ? { spoiler: true } : {}),
    updated: value.updated,
  };
}

function sanitizeRewatchValue(value, key) {
  const title = typeof value?.title === 'string' ? value.title.trim() : '';
  if (value?.itemKey !== key || !title || title.length > 300 || !Number.isInteger(value?.count) || value.count < 0 || value.count > 1000) return undefined;
  if (!Number.isFinite(value?.updated)) return undefined;
  const rawHistory = Array.isArray(value.history) ? value.history.slice(0, 100) : [];
  const history = rawHistory
    .filter(run => run && Number.isInteger(run.runNumber) && run.runNumber >= 1 && Number.isFinite(run.startedAt) && Number.isFinite(run.completedAt))
    .map(run => ({ runNumber: run.runNumber, startedAt: run.startedAt, completedAt: run.completedAt }));
  let activeRun;
  if (value.activeRun && typeof value.activeRun === 'object') {
    const ar = value.activeRun;
    if (Number.isInteger(ar.runNumber) && ar.runNumber >= 1 && Number.isFinite(ar.startedAt) && Array.isArray(ar.episodes)) {
      const eps = ar.episodes.slice(0, 5000).filter(ep => typeof ep === 'string' && ep.length <= 145);
      activeRun = { runNumber: ar.runNumber, startedAt: ar.startedAt, episodes: [...new Set(eps)] };
    }
  }
  return {
    itemKey: key,
    title,
    count: value.count,
    ...(activeRun ? { activeRun } : {}),
    history,
    updated: value.updated,
  };
}

function sanitizeSmartFolderValue(value, key) {
  const name = typeof value?.name === 'string' ? value.name.trim() : '';
  const color = value?.color === undefined ? 'steel' : value.color;
  if (value?.id !== key || !name || name.length > 50 || /[\x00-\x1f\x7f]/.test(name)) return undefined;
  if (!ALLOWED_FOLDER_COLORS.has(color) || !Number.isFinite(value?.created) || !Number.isFinite(value?.updated)) return undefined;
  const r = value?.rules;
  if (!r || typeof r !== 'object' || !['video', 'reading'].includes(r.mode)) return undefined;
  const rules = {
    mode: r.mode,
    ...(typeof r.mediaType === 'string' && ['', 'movie', 'tv', 'anime'].includes(r.mediaType) ? { mediaType: r.mediaType } : {}),
    ...(typeof r.status === 'string' && ['', 'active', 'watching', 'completed', 'hold', 'dropped', 'planned'].includes(r.status) ? { status: r.status } : {}),
    ...(Number.isFinite(r.minRating) && r.minRating >= 0 && r.minRating <= 10 ? { minRating: r.minRating } : {}),
    ...(Number.isFinite(r.maxRuntime) && r.maxRuntime >= 0 && r.maxRuntime <= 600 ? { maxRuntime: r.maxRuntime } : {}),
    ...(typeof r.genre === 'string' && r.genre.length <= 60 ? { genre: r.genre } : {}),
    ...(typeof r.format === 'string' && r.format.length <= 30 ? { format: r.format } : {}),
  };
  return { id: key, name, color, rules, created: value.created, updated: value.updated };
}

function isValidSkipSegment(segment, seenKinds) {
  return ['intro', 'recap', 'credits'].includes(segment?.kind) && !seenKinds.has(segment.kind)
    && Number.isFinite(segment.start) && Number.isFinite(segment.end)
    && segment.start >= 0 && segment.end > segment.start && segment.end <= 86400;
}

function sanitizeSkipValue(value) {
  if (!Array.isArray(value) || value.length > 3) return undefined;
  const kinds = new Set();
  const clean = [];
  for (const segment of value) {
    if (!isValidSkipSegment(segment, kinds)) return undefined;
    kinds.add(segment.kind);
    clean.push({ kind: segment.kind, start: segment.start, end: segment.end });
  }
  return clean;
}

function isSafeSubtitleString(value, maxLen) {
  return typeof value === 'string' && value.length <= maxLen && !/[\x00-\x1f\x7f]/.test(value);
}

function sanitizeSubtitleValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Number.isFinite(value.updated)) return undefined;
  let url;
  if (value.url !== undefined) {
    if (!isSafeSubtitleString(value.url, 1024) || !/^https?:\/\//i.test(value.url)) return undefined;
    url = value.url;
  }
  const strFields = [['language', 60], ['release', 240], ['releaseGroup', 60], ['provider', 32], ['source', 100]];
  /** @type {Record<string, string | number>} */
  const out = { updated: value.updated };
  if (url) out.url = url;
  for (const [field, maxLen] of strFields) {
    if (value[field] !== undefined) {
      if (!isSafeSubtitleString(value[field], maxLen)) return undefined;
      if (value[field]) out[field] = value[field];
    }
  }
  if (value.offset !== undefined) {
    if (typeof value.offset !== 'number' || !Number.isFinite(value.offset) || value.offset < -30 || value.offset > 30) return undefined;
    out.offset = value.offset;
  }
  if (value.timingRate !== undefined) {
    if (typeof value.timingRate !== 'number' || !Number.isFinite(value.timingRate) || value.timingRate < 0.9 || value.timingRate > 1.1) return undefined;
    out.timingRate = value.timingRate;
  }
  const hasMeaningfulField = Boolean(out.url || out.release || out.releaseGroup || out.language || out.offset !== undefined || out.timingRate !== undefined);
  return hasMeaningfulField ? out : undefined;
}

const LIBRARY_VALUE_SANITIZERS = {
  preferences: sanitizePreferenceValue,
  saved: sanitizeSavedValue,
  reading: sanitizeReadingValue,
  ratings: sanitizeRatingValue,
  history: sanitizeHistoryValue,
  watched: sanitizeWatchedValue,
  progress: sanitizeProgressValue,
  folders: sanitizeFolderValue,
  notes: sanitizeNoteValue,
  rewatches: sanitizeRewatchValue,
  smartFolders: sanitizeSmartFolderValue,
  skips: sanitizeSkipValue,
  subtitles: sanitizeSubtitleValue,
};

function libraryValue(kind, value, key) {
  if (value === null) return null;
  return Object.hasOwn(LIBRARY_VALUE_SANITIZERS, kind)
    ? LIBRARY_VALUE_SANITIZERS[kind](value, key)
    : undefined;
}

function pruneExpiredAttempts(now) {
  for (const [key, entry] of attempts) {
    if (now >= entry.expires) attempts.delete(key);
  }
}

const attemptsPruneTimer = setInterval(() => pruneExpiredAttempts(Date.now()), 60_000);
attemptsPruneTimer.unref();

function recordAttemptKey(key, now, windowMs = 15 * 60_000) {
  const existing = attempts.get(key);
  if (existing && now < existing.expires) {
    existing.count++;
    return existing.count;
  }
  if (!attempts.has(key) && attempts.size >= MAX_ATTEMPT_KEYS) {
    pruneExpiredAttempts(now);
    if (attempts.size >= MAX_ATTEMPT_KEYS) {
      const oldest = attempts.keys().next().value;
      if (oldest) attempts.delete(oldest);
    }
  }
  const entry = { count: 1, expires: now + windowMs };
  attempts.set(key, entry);
  return entry.count;
}

function getAttemptCount(key, now) {
  const entry = attempts.get(key);
  if (!entry) return 0;
  if (now >= entry.expires) {
    attempts.delete(key);
    return 0;
  }
  return entry.count;
}

async function handleGetAccount(request, response) {
  const account = await sessionRow(request, response, true);
  if (!account) return { code: 200, body: { account: null, library: null } };
  const payload = await buildAccountPayload(account, account);
  const revisions = typeof account.revisions === 'string' ? JSON.parse(account.revisions) : account.revisions;
  const versions = libraryKinds.map(kind => String(revisions?.[kind] ?? 0));
  const prefix = `v1:${account.id}:${payload.createdAt ?? 0}:`;
  const cursor = prefix + versions.join(',');
  const supplied = request.headers?.['x-library-revision'];
  if (typeof supplied === 'string') {
    const old = supplied.startsWith(prefix) ? supplied.slice(prefix.length).split(',') : [];
    const partial = old.length === versions.length && old.every(value => /^\d+$/.test(value));
    const kinds = partial ? libraryKinds.filter((_, i) => old[i] !== versions[i]) : libraryKinds;
    // Replace entire changed buckets, including empty ones, so deletion and
    // reorder semantics need no tombstone storage or per-edit change log.
    return { code: 200, headers: { 'cache-control': 'private, no-store', vary: 'X-Library-Revision' },
      body: { account: payload, library: await readLibrary(account.id, kinds), cursor, partial } };
  }
  const hash = createHash('sha256').update(JSON.stringify([payload, cursor]));
  const etag = `W/"${hash.digest('hex').slice(0, 16)}"`;
  const validators = request.headers?.['if-none-match']?.split(',').map(v => v.trim().replace(/^W\//, ''));
  const headers = { etag, 'cache-control': 'private, no-cache', vary: 'X-Library-Revision' };
  if (validators?.includes('*') || validators?.includes(etag.slice(2))) {
    return { code: 304, body: null, headers };
  }
  return { code: 200, body: { account: payload, library: await readLibrary(account.id) }, headers };
}

async function handleGetSessions(request, account) {
  if (!account) return status(401, 'Sign in first.');
  const now = Date.now();
  const currentHash = hashToken(sessionToken(request) || '');
  const rows = await listAccountSessions.all(account.id, now);
  const sessions = rows.map(row => ({
    id: row.id || createHash('sha256').update(`${row.token_hash}:public`).digest('hex').slice(0, 32),
    device: row.device || 'Browser session',
    createdAt: row.created_at != null ? Number(row.created_at) : null,
    lastSeen: row.last_seen != null ? Number(row.last_seen) : (row.created_at != null ? Number(row.created_at) : null),
    expires: Number(row.expires),
    current: row.token_hash === currentHash,
  }));
  sessions.sort((a, b) => (a.current === b.current ? (b.lastSeen || 0) - (a.lastSeen || 0) : a.current ? -1 : 1));
  return { code: 200, body: { sessions } };
}

async function handleRevokeSession(request, account, body) {
  if (!account) return status(401, 'Sign in first.');
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!/^[a-f0-9-]{16,64}$/i.test(sessionId)) {
    return status(400, 'Choose a valid session to revoke.');
  }
  if (account.sessionId && sessionId === account.sessionId) {
    return status(400, 'Use Sign out to end your current session.');
  }
  const result = await removeSessionById.run(account.id, sessionId);
  if (result?.changes) {
    logSecurityEvent('session_revoked', { ip: clientAddress(request), accountId: account.id });
  }
  return { code: 200, body: { ok: true, revoked: Boolean(result?.changes) } };
}

async function handleUpdateProfile(request, account, body) {
  if (!account) return status(401, 'Sign in first.');
  const hasDisplayName = body && Object.hasOwn(body, 'displayName');
  const hasAvatarColor = body && Object.hasOwn(body, 'avatarColor');
  const hasUsername = body && typeof body.username === 'string' && body.username.trim().length > 0;

  let nextDisplayName = account.displayName ?? null;
  if (hasDisplayName) {
    if (body.displayName === null || body.displayName === '') {
      nextDisplayName = null;
    } else if (typeof body.displayName === 'string') {
      const trimmed = body.displayName.trim();
      if (trimmed.length > 40 || /[\x00-\x1f\x7f]/.test(trimmed)) {
        return status(400, 'Display name must be 40 characters or fewer.');
      }
      nextDisplayName = trimmed || null;
    } else {
      return status(400, 'Invalid display name.');
    }
  }

  let nextAvatarColor = account.avatarColor || 'ember';
  if (hasAvatarColor) {
    if (typeof body.avatarColor !== 'string' || !ALLOWED_AVATAR_COLORS.has(body.avatarColor)) {
      return status(400, 'Choose a supported avatar color.');
    }
    nextAvatarColor = body.avatarColor;
  }

  let nextUsername = account.username;
  const renamingUsername = hasUsername && body.username.trim() !== account.username;
  if (renamingUsername) {
    const candidate = body.username.trim();
    if (!/^[a-z0-9][a-z0-9_-]{2,29}$/i.test(candidate)) {
      return status(400, 'Use 3–30 letters, numbers, underscores, or hyphens for your username.');
    }
    const password = body?.password;
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return status(400, 'Enter your current password to change your username.');
    }
    const now = Date.now();
    const ip = clientAddress(request);
    const limitKey = `change-username:${ip}:${account.id}`;
    if (getAttemptCount(limitKey, now) >= 8) {
      logSecurityEvent('auth_rate_limited', { scope: 'change-username', ip, accountId: account.id });
      return status(429, 'Too many attempts. Try again in 15 minutes.');
    }
    recordAttemptKey(limitKey, now);
    const record = await accountById.get(account.id);
    if (!record) return status(401, 'Sign in first.');
    const derived = await derivePasswordHash(password, record.salt, ip);
    if (!derived) return status(429, 'Too many account requests are in progress. Try again in a moment.');
    if (!timingSafeEqual(derived, Buffer.from(record.password_hash, 'hex'))) {
      logSecurityEvent('auth_failed', { action: 'change-username', ip, accountId: account.id });
      return status(401, 'Current password is incorrect.');
    }
    attempts.delete(limitKey);
    nextUsername = candidate;
  }

  const conflict = await db.transaction(async () => {
    await db.lockAccount(account.id);
    if (renamingUsername) {
      const existing = await accountByName.get(nextUsername);
      if (existing && existing.id !== account.id) return true;
      await updateAccountUsername.run(nextUsername, account.id);
    }
    if (hasDisplayName || hasAvatarColor) {
      await updateAccountProfile.run(nextDisplayName, nextAvatarColor, account.id);
    }
    return false;
  });

  if (conflict) return status(409, 'That username is already in use.');
  if (renamingUsername) {
    logSecurityEvent('username_changed', { ip: clientAddress(request), accountId: account.id });
  }
  const updated = await accountById.get(account.id);
  return { code: 200, body: { ok: true, account: await buildAccountPayload(updated) } };
}

async function handleClearLibrary(request, account, body) {
  if (!account) return status(401, 'Sign in first.');
  const password = body?.password;
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return status(400, 'Enter your password to clear your synced library.');
  }
  const now = Date.now();
  const ip = clientAddress(request);
  const limitKey = `clear-library:${ip}:${account.id}`;
  if (getAttemptCount(limitKey, now) >= 5) {
    logSecurityEvent('auth_rate_limited', { scope: 'clear-library', ip, accountId: account.id });
    return status(429, 'Too many attempts. Try again in 15 minutes.');
  }
  recordAttemptKey(limitKey, now);
  const record = await accountById.get(account.id);
  if (!record) return status(401, 'Sign in first.');
  const derived = await derivePasswordHash(password, record.salt, ip);
  if (!derived) return status(429, 'Too many account requests are in progress. Try again in a moment.');
  if (!timingSafeEqual(derived, Buffer.from(record.password_hash, 'hex'))) {
    logSecurityEvent('auth_failed', { action: 'clear-library', ip, accountId: account.id });
    return status(401, 'Password is incorrect.');
  }
  const keepPreferences = body?.keepPreferences !== false;
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    if (keepPreferences) {
      await clearAccountLibraryKeepPrefs.run(account.id);
      await clearAccountVersionsKeepPrefs.run(account.id);
    } else {
      await clearAccountLibraryAll.run(account.id);
      await clearAccountVersionsAll.run(account.id);
    }
  });
  attempts.delete(limitKey);
  logSecurityEvent('library_cleared', { ip, accountId: account.id, keepPreferences });
  return { code: 200, body: { ok: true, account: await buildAccountPayload(record), library: await readLibrary(account.id) } };
}

function clearSessionCookies(response) {
  const cleared = cookie === legacyCookie
    ? `${cookie}=; ${cookieFlags}; Max-Age=0`
    : [`${cookie}=; ${cookieFlags}; Max-Age=0`, `${legacyCookie}=; ${cookieFlags}; Max-Age=0`];
  response.setHeader('Set-Cookie', cleared);
}

async function handleSignOut(request, response) {
  const token = sessionToken(request);
  if (token) await removeSession.run(hashToken(token));
  clearSessionCookies(response);
  return { code: 200, body: { account: null } };
}

async function handleRecoveryCode(request, account, body) {
  if (!account) return status(401, 'Sign in first.');
  const currentPassword = body?.password;
  if (typeof currentPassword !== 'string' || currentPassword.length < 8 || currentPassword.length > 128) {
    return status(400, 'Enter your current password to generate a recovery code.');
  }
  const now = Date.now();
  const ip = clientAddress(request);
  const limitKey = `recovery-code:${ip}:${account.id}`;
  if (getAttemptCount(limitKey, now) >= 8) {
    logSecurityEvent('auth_rate_limited', { scope: 'recovery-code', ip, accountId: account.id });
    return status(429, 'Too many attempts. Try again in 15 minutes.');
  }
  recordAttemptKey(limitKey, now);
  const record = await accountById.get(account.id);
  if (!record) return status(401, 'Sign in first.');
  const derived = await derivePasswordHash(currentPassword, record.salt, ip);
  if (!derived) return status(429, 'Too many account requests are in progress. Try again in a moment.');
  if (!timingSafeEqual(derived, Buffer.from(record.password_hash, 'hex'))) {
    logSecurityEvent('auth_failed', { action: 'recovery-code', ip, accountId: account.id });
    return status(401, 'Current password is incorrect.');
  }
  attempts.delete(limitKey);
  const code = randomBytes(24).toString('hex');
  await createRecovery.run(account.id, hashToken(code), now + recoveryCodeTtlMs);
  logSecurityEvent('recovery_code_generated', { ip, accountId: account.id });
  return { code: 200, body: { code, expiresAt: now + recoveryCodeTtlMs } };
}

async function handleRevokeRecoveryCode(request, account) {
  if (!account) return status(401, 'Sign in first.');
  await deleteRecovery.run(account.id);
  logSecurityEvent('recovery_code_revoked', { ip: clientAddress(request), accountId: account.id });
  return { code: 200, body: { ok: true } };
}

async function handleChangePassword(request, response, account, body) {
  if (!account) return status(401, 'Sign in first.');
  const currentPassword = body?.currentPassword;
  const newPassword = body?.newPassword;
  if (typeof currentPassword !== 'string' || currentPassword.length < 8 || currentPassword.length > 128
    || typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    return status(400, 'Enter your current password and a new password of 8–128 characters.');
  }
  const now = Date.now();
  const ip = clientAddress(request);
  const limitKey = `change-password:${ip}:${account.id}`;
  if (getAttemptCount(limitKey, now) >= 8) {
    logSecurityEvent('auth_rate_limited', { scope: 'change-password', ip, accountId: account.id });
    return status(429, 'Too many attempts. Try again in 15 minutes.');
  }
  recordAttemptKey(limitKey, now);
  const record = await accountById.get(account.id);
  if (!record) return status(401, 'Sign in first.');
  const derivedCurrent = await derivePasswordHash(currentPassword, record.salt, ip);
  if (!derivedCurrent) return status(429, 'Too many account requests are in progress. Try again in a moment.');
  if (!timingSafeEqual(derivedCurrent, Buffer.from(record.password_hash, 'hex'))) {
    logSecurityEvent('auth_failed', { action: 'change-password', ip, accountId: account.id });
    return status(401, 'Current password is incorrect.');
  }
  const salt = randomBytes(24).toString('hex');
  const nextHash = await derivePasswordHash(newPassword, salt, ip);
  if (!nextHash) return status(429, 'Too many account requests are in progress. Try again in a moment.');
  const nextToken = randomBytes(32).toString('hex');
  const device = parseSessionDevice(request);
  const changedAt = Date.now();
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    await updatePassword.run(salt, nextHash.toString('hex'), account.id);
    await removeAccountSessions.run(account.id);
    await addSession.run(hashToken(nextToken), account.id, changedAt + maxAge * 1000, randomBytes(16).toString('hex'), changedAt, changedAt, device);
  });
  attempts.delete(limitKey);
  response.setHeader('Set-Cookie', `${cookie}=${nextToken}; ${cookieFlags}; Max-Age=${maxAge}`);
  logSecurityEvent('password_changed', { ip, accountId: account.id });
  return { code: 200, body: { ok: true } };
}

async function handleDeleteAccount(request, response, account, body) {
  if (!account) return status(401, 'Sign in first.');
  const password = body?.password;
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return status(400, 'Enter your password to delete this account.');
  }
  const now = Date.now();
  const ip = clientAddress(request);
  const limitKey = `delete-account:${ip}:${account.id}`;
  if (getAttemptCount(limitKey, now) >= 5) {
    logSecurityEvent('auth_rate_limited', { scope: 'delete-account', ip, accountId: account.id });
    return status(429, 'Too many attempts. Try again in 15 minutes.');
  }
  recordAttemptKey(limitKey, now);
  const record = await accountById.get(account.id);
  if (!record) return status(401, 'Sign in first.');
  const derived = await derivePasswordHash(password, record.salt, ip);
  if (!derived) return status(429, 'Too many account requests are in progress. Try again in a moment.');
  if (!timingSafeEqual(derived, Buffer.from(record.password_hash, 'hex'))) {
    logSecurityEvent('auth_failed', { action: 'delete-account', ip, accountId: account.id });
    return status(401, 'Password is incorrect.');
  }
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    await deleteAccountRow.run(account.id);
  });
  attempts.delete(limitKey);
  clearSessionCookies(response);
  logSecurityEvent('account_deleted', { ip, accountId: account.id });
  return { code: 200, body: { account: null, deleted: true } };
}

async function handleRevokeOther(request, account) {
  if (!account) return status(401, 'Sign in first.');
  await removeOtherSessions.run(account.id, hashToken(sessionToken(request)));
  logSecurityEvent('sessions_revoked', { ip: clientAddress(request), accountId: account.id });
  return { code: 200, body: { ok: true } };
}

async function handleNotificationsReadAll(account, body) {
  if (!account) return status(401, 'Sign in first.');
  if (body?.accountId != null && account.id !== body.accountId) return status(409, 'The signed-in account changed.');
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    await markAllNotificationsRead.run(account.id);
    await pruneAccountNotifications(account.id);
  });
  return { code: 200, body: { ok: true } };
}

async function handleNotificationsClearRead(account, body) {
  if (!account) return status(401, 'Sign in first.');
  if (body?.accountId != null && account.id !== body.accountId) return status(409, 'The signed-in account changed.');
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    await clearReadNotifications.run(account.id);
  });
  return { code: 200, body: { ok: true } };
}

async function handleClearHistory(account, body) {
  if (!account) return status(401, 'Sign in first.');
  if (body?.accountId != null && account.id !== body.accountId) return status(409, 'The signed-in account changed.');
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    await clearKindEntries.run(account.id, 'history');
    await clearKindVersions.run(account.id, 'history');
  });
  return { code: 200, body: { ok: true } };
}

async function handleNotificationRead(account, body) {
  if (!account) return status(401, 'Sign in first.');
  if (body?.accountId != null && account.id !== body.accountId) return status(409, 'The signed-in account changed.');
  if (typeof body?.key !== 'string' || !/^[\w-]{1,100}$/.test(body.key)) return status(400, 'Invalid notification.');
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    const entry = await getEntry.get(account.id, 'notifications', body.key);
    if (entry) await setEntry.run(account.id, 'notifications', body.key, JSON.stringify({ ...JSON.parse(entry.value), read: true }));
  });
  return { code: 200, body: { ok: true } };
}

async function handleNotificationDismiss(account, body) {
  if (!account) return status(401, 'Sign in first.');
  if (body?.accountId != null && account.id !== body.accountId) return status(409, 'The signed-in account changed.');
  if (typeof body?.key !== 'string' || !/^[\w-]{1,100}$/.test(body.key)) return status(400, 'Invalid notification.');
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    await removeEntry.run(account.id, 'notifications', body.key);
  });
  return { code: 200, body: { ok: true } };
}

function resolvePreviousRevision(version, prior) {
  const rawPrevious = Number(version?.updated ?? prior?.updated ?? prior?.added ?? 0);
  return Number.isFinite(rawPrevious) ? Math.trunc(rawPrevious) : 0;
}

const VALID_LIBRARY_KINDS = new Set(['saved', 'ratings', 'progress', 'reading', 'skips', 'subtitles', 'watched', 'preferences', 'history', 'folders', 'notes', 'rewatches', 'smartFolders']);

async function handleLibraryUpdate(account, body) {
  if (!account) return status(401, 'Sign in to update this library.');
  const { accountId, playback } = body || {};
  if (account.id !== accountId) return status(409, 'The signed-in account changed. Reload to update the library.');
  // The only batch is a playback checkpoint for a single title and session.
  const paired = playback !== undefined;
  if (paired && (!Array.isArray(playback) || playback.length !== 2
    || playback[0]?.kind !== 'progress' || playback[1]?.kind !== 'history'
    || !playback[0].value || playback[1].value?.mediaKey !== playback[0].key)) {
    return status(400, 'Invalid playback checkpoint.');
  }
  const now = Date.now();
  const changes = [];
  for (const { kind, key, value, at, expectedAt } of paired ? playback : [body]) {
    if (!VALID_LIBRARY_KINDS.has(kind) || typeof key !== 'string' || !LIBRARY_KEY_PATTERN.test(key) || key.length > 145) {
      return status(400, 'Invalid library entry.');
    }
    const entry = libraryValue(kind, value, key);
    if (entry === undefined) return status(400, 'Invalid library entry.');
    if (expectedAt != null && !Number.isSafeInteger(expectedAt)) return status(400, 'Invalid library revision.');
    const timestamp = safeTimestamp(Number.isSafeInteger(at) ? at : entry?.updated, now, now + 60000);
    const serialized = entry === null ? null : JSON.stringify(entry);
    const bytes = serialized === null ? 0 : Buffer.byteLength(serialized, 'utf8');
    if (bytes > maxRowBytesForKind(kind)) return status(413, 'This library entry exceeds the maximum allowed size.');
    changes.push({ kind, key, serialized, bytes, timestamp, expectedAt });
  }
  return db.transaction(async () => {
    await db.lockAccount(accountId);
    const writes = [];
    const revisions = paired
      ? await playbackRevisions.all(changes[0].key, changes[1].key, accountId, accountId, accountId)
      : await singleRevision.all(changes[0].kind, changes[0].key, accountId, accountId, accountId);
    let prior, stale = false, addedRows = 0, addedBytes = 0;
    for (const { kind, key, serialized, bytes, timestamp, expectedAt } of changes) {
      const before = revisions.find(row => row.kind === kind);
      prior = paired && before.updated != null ? null : JSON.parse(before.value || 'null');
      const previous = resolvePreviousRevision(before, prior);
      if (timestamp < previous || (expectedAt != null && expectedAt !== previous)) {
        stale = true;
        continue;
      }
      if (before.value == null) addedRows++;
      addedBytes += bytes - Buffer.byteLength(before.value || '', 'utf8');
      writes.push({ kind, key, serialized, version: Math.max(previous + 1, timestamp) });
    }
    if (!writes.length) return { code: 200, body: { ok: true, stale: true } };
    const [first] = writes;
    if (first.serialized === null) {
      await removeEntry.run(accountId, first.kind, first.key);
      await setVersion.run(accountId, first.kind, first.key, first.version);
      await prunePlaybackVersions.run(accountId, maxPlaybackVersionsPerAccount);
    } else {
      if (addedRows > 0 || addedBytes > 0) {
        const usage = revisions[0];
        const exceedsRows = Number(usage?.total || 0) + addedRows > maxLibraryRowsPerAccount;
        if (exceedsRows || Number(usage?.bytes || 0) + addedBytes > maxLibraryBytesPerAccount) {
          logSecurityEvent('storage_quota_exceeded', { accountId, kind: first.kind, reason: exceedsRows ? 'rows' : 'bytes' });
          return status(400, 'Library storage limit reached.');
        }
      }
      if (paired) {
        const payload = JSON.stringify(writes);
        await setImportEntries.run(accountId, payload);
        await setImportVersions.run(accountId, payload);
      } else {
        await setEntry.run(accountId, first.kind, first.key, first.serialized);
        await setVersion.run(accountId, first.kind, first.key, first.version);
      }
    }
    return { code: 200, body: paired ? { ok: true, stale } : { ok: true, revision: first.version, prior } };
  });
}

const IMPORT_ALLOWED_KINDS = ['saved', 'watched', 'ratings', 'progress', 'reading', 'subtitles', 'history', 'preferences', 'folders', 'notes', 'rewatches', 'smartFolders'];
const LIBRARY_KEY_PATTERN = /^[a-z0-9][\w.-]*(?:\/[\w-]+)?$/i;

function collectImportBucketOps(kind, bucket, validOps, state) {
  for (const [key, rawValue] of Object.entries(bucket)) {
    if (validOps.length >= 5000 || typeof key !== 'string' || !LIBRARY_KEY_PATTERN.test(key) || key.length > 145 || rawValue === null) {
      state.skipped++;
      continue;
    }
    const entry = libraryValue(kind, rawValue, key);
    if (entry === undefined) { state.skipped++; continue; }
    validOps.push({ kind, key, entry });
  }
}

function collectImportOps(incoming) {
  const validOps = [];
  const state = { skipped: 0 };
  for (const kind of IMPORT_ALLOWED_KINDS) {
    const bucket = incoming[kind];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    collectImportBucketOps(kind, bucket, validOps, state);
  }
  return { validOps, skipped: state.skipped };
}

function recordImportedEntry(state, composite, kind, key, entry, version, isNew) {
  const serialized = JSON.stringify(entry);
  const nextBytes = Buffer.byteLength(serialized, 'utf8');
  if (nextBytes > maxRowBytesForKind(kind)) {
    state.skipped++;
    return;
  }
  const prevBytes = state.byteMap.get(composite) || 0;
  if (state.totalBytes - prevBytes + nextBytes > maxLibraryBytesPerAccount) {
    state.skipped++;
    return;
  }
  state.writes.push({ kind, key, serialized, version });
  if (isNew) state.rowCount++;
  state.totalBytes = state.totalBytes - prevBytes + nextBytes;
  state.byteMap.set(composite, nextBytes);
  state.existingMap.set(composite, entry);
  state.versionMap.set(composite, version);
  state.counts[kind]++;
  state.totalImported++;
}

function planPreferenceImportOp(composite, key, entry, existing, state) {
  if (existing !== null || state.rowCount >= maxLibraryRowsPerAccount) {
    state.skipped++;
    return;
  }
  recordImportedEntry(state, composite, 'preferences', key, entry, state.now, true);
}

function planVersionedImportOp(composite, kind, key, entry, existing, state) {
  const incomingTs = safeTimestamp(entry?.updated ?? entry?.added, state.now, state.now + 60000);
  const existingTs = resolvePreviousRevision(
    state.versionMap.has(composite) ? { updated: state.versionMap.get(composite) } : null,
    existing,
  );
  if (existing !== null && incomingTs <= existingTs) {
    state.skipped++;
    return;
  }
  if (existing === null && state.rowCount >= maxLibraryRowsPerAccount) {
    state.skipped++;
    return;
  }
  const nextVersion = Math.max(existingTs + 1, incomingTs);
  recordImportedEntry(state, composite, kind, key, entry, nextVersion, existing === null);
}

function planSingleImportOp({ kind, key, entry }, state) {
  const composite = `${kind}\0${key}`;
  const existing = state.existingMap.has(composite) ? state.existingMap.get(composite) : null;
  if (kind === 'preferences') {
    planPreferenceImportOp(composite, key, entry, existing, state);
    return;
  }
  planVersionedImportOp(composite, kind, key, entry, existing, state);
}

function planLibraryImport(validOps, existingRows, usage, now, counts) {
  const existingMap = new Map();
  const byteMap = new Map();
  const versionMap = new Map();
  const rowCount = Number(usage?.total ?? 0);
  const totalBytes = Number(usage?.bytes ?? 0);
  for (const row of existingRows) {
    const composite = `${row.kind}\0${row.key}`;
    if (row.updated != null) versionMap.set(composite, Number(row.updated));
    if (row.value == null) continue;
    existingMap.set(composite, JSON.parse(row.value));
    byteMap.set(composite, Buffer.byteLength(row.value, 'utf8'));
  }
  const state = { existingMap, byteMap, versionMap, rowCount, totalBytes, now, counts, writes: [], skipped: 0, totalImported: 0 };
  for (const op of validOps) planSingleImportOp(op, state);
  return state;
}

async function applyImportWrites(accountId, writes) {
  if (!writes.length) return;
  // Keep the entire batch and its conflict revisions atomic without paying
  // two database round trips for every imported episode.
  const payload = JSON.stringify(writes);
  await setImportEntries.run(accountId, payload);
  await setImportVersions.run(accountId, payload);
  await prunePlaybackVersions.run(accountId, maxPlaybackVersionsPerAccount);
}

async function handleLibraryImport(account, body) {
  if (!account) return status(401, 'Sign in to import your library.');
  const { accountId, library: incoming } = body || {};
  if (account.id !== accountId) return status(409, 'The signed-in account changed. Reload to import.');
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return status(400, 'Invalid library import payload.');
  const { validOps, skipped: initialSkipped } = collectImportOps(incoming);
  const counts = Object.fromEntries(IMPORT_ALLOWED_KINDS.map(k => [k, 0]));
  let totalImported = 0;
  let skipped = initialSkipped;
  await db.transaction(async () => {
    await db.lockAccount(account.id);
    const keys = JSON.stringify(validOps.map(({ kind, key }) => ({ kind, key })));
    const existingRows = await importRevisions.all(keys, account.id, account.id);
    const usage = await libraryUsage.get(account.id);
    const plan = planLibraryImport(validOps, existingRows, usage, Date.now(), counts);
    totalImported = plan.totalImported;
    skipped += plan.skipped;
    await applyImportWrites(account.id, plan.writes);
  });
  const library = body.includeLibrary === false ? undefined : await readLibrary(account.id);
  return { code: 200, body: { ok: true, imported: counts, totalImported, skipped, library } };
}

async function handleMarkEpisodes(account, body) {
  if (!account) return status(401, 'Sign in first.');
  const { accountId, item, episodes } = body || {};
  if (accountId !== account.id) return status(409, 'The signed-in account changed. Reload to update the library.');
  const cleanItem = sanitizeItem(item);
  if (cleanItem?.type !== 'tv' || !/^[\w.-]{1,100}$/.test(cleanItem.key)
    || !Array.isArray(episodes) || !episodes.length || episodes.length > 500
    || !episodes.every(episode => typeof episode === 'string' && /^[\w-]{1,40}$/.test(episode))) {
    return status(400, 'Invalid episode batch.');
  }
  const updated = Date.now();
  const compactItem = minimalWatchedItem(cleanItem);
  const entry = JSON.stringify({ item: compactItem, updated });
  const uniqueEpisodes = [...new Set(episodes)];
  const entryBytes = Buffer.byteLength(entry, 'utf8');
  const mediaKeys = JSON.stringify(uniqueEpisodes.map(episode => `${cleanItem.key}/${episode}`));
  return db.transaction(async () => {
    await db.lockAccount(account.id);
    const usage = await libraryUsage.get(account.id);
    const totalRows = Number(usage?.total || 0);
    const totalBytes = Number(usage?.bytes || 0);
    if (totalRows + uniqueEpisodes.length > maxLibraryRowsPerAccount
      || totalBytes + uniqueEpisodes.length * entryBytes > maxLibraryBytesPerAccount) {
      logSecurityEvent('storage_quota_exceeded', { accountId: account.id, kind: 'watched', action: 'mark-episodes' });
      return status(400, 'Library storage limit reached.');
    }
    await setWatchedEpisodes.run(account.id, entry, mediaKeys);
    await clearEpisodeProgress.run(account.id, mediaKeys);
    await setEpisodeVersions.run(account.id, updated, mediaKeys);
    await prunePlaybackVersions.run(account.id, maxPlaybackVersionsPerAccount);
    return { code: 200, body: { ok: true, updated } };
  });
}

function applyCompleteSeries({ accountId, key, episodes, validTotalEpisodes }) {
  return db.transaction(async () => {
    await db.lockAccount(accountId);
    const existing = await singleRevision.get('saved', key, accountId, accountId, accountId);
    if (!existing?.value) return status(409, 'Save the series before completing it.');
    const previous = JSON.parse(existing.value);
    if (previous.type !== 'tv') return status(400, 'This title is not a series.');
    const updated = Math.max(Date.now(), Number(existing.updated ?? 0) + 1);
    const saved = { ...previous, totalEpisodes: validTotalEpisodes ?? previous.totalEpisodes, watchStatus: 'completed', completedAt: updated, updated };
    const savedSerialized = JSON.stringify(saved);
    const compactWatched = minimalWatchedItem(saved);
    const entry = JSON.stringify({ item: compactWatched, updated });
    const uniqueEpisodes = [...new Set(episodes)];
    const entryBytes = Buffer.byteLength(entry, 'utf8');
    if (uniqueEpisodes.length) {
      const totalRows = Number(existing.total || 0);
      const totalBytes = Number(existing.bytes || 0);
      if (totalRows + uniqueEpisodes.length > maxLibraryRowsPerAccount
        || totalBytes + uniqueEpisodes.length * entryBytes > maxLibraryBytesPerAccount) {
        logSecurityEvent('storage_quota_exceeded', { accountId, kind: 'watched', action: 'complete-series' });
        return status(400, 'Library storage limit reached.');
      }
    }
    await setEntry.run(accountId, 'saved', key, savedSerialized);
    await setVersion.run(accountId, 'saved', key, updated);
    if (uniqueEpisodes.length) {
      const mediaKeys = JSON.stringify(uniqueEpisodes.map(episode => `${key}/${episode}`));
      await setWatchedEpisodes.run(accountId, entry, mediaKeys);
      await clearEpisodeProgress.run(accountId, mediaKeys);
      await setEpisodeVersions.run(accountId, updated, mediaKeys);
      await prunePlaybackVersions.run(accountId, maxPlaybackVersionsPerAccount);
    }
    return { code: 200, body: { saved, updated } };
  });
}

async function handleCompleteSeries(account, body) {
  if (!account) return status(401, 'Sign in first.');
  const { accountId, item, episodes } = body || {};
  if (accountId !== account.id) return status(409, 'The signed-in account changed. Reload to update the library.');
  const key = item?.key;
  if (item?.type !== 'tv' || typeof key !== 'string' || !/^[\w.-]{1,100}$/.test(key)
    || !Array.isArray(episodes) || episodes.length > 2500 || !episodes.every(episode => typeof episode === 'string' && /^[\w-]{1,40}$/.test(episode))) {
    return status(400, 'Invalid series completion.');
  }
  const validTotalEpisodes = Number.isSafeInteger(item.totalEpisodes) && item.totalEpisodes > 0 && item.totalEpisodes <= 100_000
    ? item.totalEpisodes
    : undefined;
  return applyCompleteSeries({ accountId: account.id, key, episodes: episodes.filter(episode => !isSpecialEpisodeKey(episode)), validTotalEpisodes });
}

function checkAndRecordAuthAttempts(path, ip, username, now) {
  const limitKey = `${path}:${ip}:${username.toLowerCase()}`;
  const unifiedIpKey = `auth:ip:${ip}`;
  const ipLimit = publicOrigin ? 15 : 60;
  if (getAttemptCount(limitKey, now) >= 8 || getAttemptCount(unifiedIpKey, now) >= ipLimit) {
    logSecurityEvent('auth_rate_limited', { scope: path, ip });
    return { limited: true, limitKey };
  }
  if (path.endsWith('/create')) {
    const signupIpKey = `signup:ip:${ip}`;
    const hourlyCap = Math.max(1, Number(process.env.AFTERFRAME_SIGNUP_PER_HOUR) || (publicOrigin ? 5 : 30));
    const dailyCap = Math.max(1, Number(process.env.AFTERFRAME_MAX_DAILY_SIGNUPS) || (publicOrigin ? 25 : 1000));
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== signupDay) { signupDay = today; dailySignups = 0; }
    if (getAttemptCount(signupIpKey, now) >= hourlyCap || dailySignups >= dailyCap) {
      logSecurityEvent('auth_rate_limited', { scope: 'signup-cap', ip });
      return { limited: true, limitKey };
    }
  }
  recordAttemptKey(limitKey, now);
  recordAttemptKey(unifiedIpKey, now);
  return { limited: false, limitKey };
}

function validateAuthActionContext({ creating, resetting, existing, body }) {
  if (creating && process.env.AFTERFRAME_REGISTRATION === 'closed') {
    return { error: status(403, 'Registration is closed on this installation.') };
  }
  if (creating && existing) {
    return { error: status(409, 'That username is already in use.') };
  }
  const resetCode = resetting && typeof body.code === 'string' && /^[a-f0-9]{48}$/i.test(body.code) ? body.code.toLowerCase() : '';
  if (resetting && !resetCode) {
    return { error: status(400, 'The username or recovery code is invalid.') };
  }
  return { resetCode };
}

async function handlePasswordReset({ existing, resetCode, salt, passwordHash, limitKey, ip }) {
  if (!existing) return status(400, 'The username or recovery code is invalid.');
  const now = Date.now();
  const reset = await db.transaction(async () => {
    await db.lockAccount(existing.id);
    if (!(await consumeRecovery.run(existing.id, hashToken(resetCode), now)).changes) return false;
    await updatePassword.run(salt, passwordHash.toString('hex'), existing.id);
    await removeAccountSessions.run(existing.id);
    return true;
  });
  if (!reset) {
    logSecurityEvent('auth_failed', { action: 'reset', ip, accountId: existing.id });
    return status(400, 'The username or recovery code is invalid.');
  }
  attempts.delete(limitKey);
  logSecurityEvent('password_reset', { ip, accountId: existing.id });
  return { code: 200, body: { ok: true } };
}

function commitAuthSession({ creating, existing, username, salt, passwordHash, previous, token, device, recoveryCodeHash = null, recoveryExpiresAt = null }) {
  return db.transaction(async () => {
    const now = Date.now();
    let record;
    if (creating) {
      record = await addAccount.get(username, salt, passwordHash.toString('hex'), now, 'ember');
      if (!record) return null;
      record.username = username;
      record.created_at = now;
      record.display_name = null;
      record.avatar_color = 'ember';
      if (recoveryCodeHash) {
        await createRecovery.run(record.id, recoveryCodeHash, recoveryExpiresAt);
      }
    } else {
      await db.lockAccount(existing.id);
      record = await accountByName.get(username);
      if (record?.password_hash !== existing.password_hash || record?.salt !== existing.salt) return null;
    }
    if (previous) await removeSession.run(hashToken(previous));
    await addSession.run(hashToken(token), record.id, now + maxAge * 1000, randomBytes(16).toString('hex'), now, now, device);
    await pruneSessions.run(record.id, record.id, maxSessionsPerAccount);
    return record;
  });
}

function parseAuthCredentials(body) {
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = body?.password;
  if (!/^[a-z0-9][a-z0-9_-]{2,29}$/i.test(username) || typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return null;
  }
  return { username, password };
}

function isPasswordMatch(existing, passwordHash) {
  return Boolean(existing) && timingSafeEqual(passwordHash, Buffer.from(existing.password_hash, 'hex'));
}

async function finishSessionAuth(request, response, { creating, existing, username, salt, passwordHash, limitKey, ip, includeRecoveryCode = false }) {
  if (!creating && !isPasswordMatch(existing, passwordHash)) {
    logSecurityEvent('auth_failed', { action: 'signin', ip });
    return status(401, 'Username or password is incorrect.');
  }
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  const generatedCode = creating && includeRecoveryCode ? randomBytes(24).toString('hex') : null;
  const generatedExpiresAt = generatedCode ? now + recoveryCodeTtlMs : null;
  await expireSessions.run(now);
  const user = await commitAuthSession({
    creating,
    existing,
    username,
    salt,
    passwordHash,
    previous: sessionToken(request),
    token,
    device: parseSessionDevice(request),
    recoveryCodeHash: generatedCode ? hashToken(generatedCode) : null,
    recoveryExpiresAt: generatedExpiresAt,
  });
  if (!user) {
    return creating ? status(409, 'That username is already in use.') : status(401, 'Username or password is incorrect.');
  }
  if (creating) {
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== signupDay) { signupDay = today; dailySignups = 0; }
    dailySignups++;
    recordAttemptKey(`signup:ip:${ip}`, now, 60 * 60_000);
    logSecurityEvent('account_created', { ip, accountId: user.id });
    if (generatedCode) logSecurityEvent('recovery_code_generated', { ip, accountId: user.id, source: 'signup' });
  }
  attempts.delete(limitKey);
  response.setHeader('Set-Cookie', `${cookie}=${token}; ${cookieFlags}; Max-Age=${maxAge}`);
  const [accountPayload, library] = await Promise.all([buildAccountPayload(user), readLibrary(user.id)]);
  return {
    code: creating ? 201 : 200,
    body: {
      account: accountPayload,
      library,
      ...(generatedCode ? { recoveryCode: generatedCode, recoveryExpiresAt: generatedExpiresAt } : {}),
    },
  };
}

async function handleAuthAction(request, response, path, body) {
  const credentials = parseAuthCredentials(body);
  if (!credentials) return status(400, 'Enter a valid username and a password of at least 8 characters.');
  const { username, password } = credentials;
  const ip = clientAddress(request);
  const now = Date.now();
  const { limited, limitKey } = checkAndRecordAuthAttempts(path, ip, username, now);
  if (limited) return status(429, 'Too many attempts. Try again in 15 minutes.');
  const creating = path.endsWith('/create');
  const resetting = path.endsWith('/reset');
  if (creating) {
    const turnstileToken = body?.['cf-turnstile-response'] ?? body?.turnstileToken;
    const turnstile = await verifyTurnstile(turnstileToken, ip, { expectedAction: 'signup' });
    if (!turnstile.ok) return status(403, turnstile.error || 'Verification failed.');
  }
  const existing = await accountByName.get(username);
  const validated = validateAuthActionContext({ creating, resetting, existing, body });
  if (validated.error) return validated.error;
  if (resetting) {
    // Verify high-entropy 192-bit recovery code BEFORE spending scrypt CPU/RAM.
    const validRecovery = existing ? await hasRecovery.get(existing.id, hashToken(validated.resetCode), now) : null;
    if (!validRecovery) {
      logSecurityEvent('auth_failed', { action: 'reset', ip });
      return status(400, 'The username or recovery code is invalid.');
    }
  }
  const salt = creating || resetting ? randomBytes(24).toString('hex') : existing?.salt || guestSalt;
  const passwordHash = await derivePasswordHash(password, salt, ip);
  if (!passwordHash) {
    logSecurityEvent('auth_rate_limited', { scope: 'scrypt-queue', ip });
    return status(429, 'Too many account requests are in progress. Try again in a moment.');
  }
  if (resetting) {
    return handlePasswordReset({ existing, resetCode: validated.resetCode, salt, passwordHash, limitKey, ip });
  }
  return finishSessionAuth(request, response, {
    creating, existing, username, salt, passwordHash, limitKey, ip, includeRecoveryCode: body?.includeRecoveryCode === true,
  });
}

const POST_ACCOUNT_HANDLERS = {
  '/api/account/signout': (request, response) => handleSignOut(request, response),
  '/api/account/profile': (request, _response, account, body) => handleUpdateProfile(request, account, body),
  '/api/account/revoke-session': (request, _response, account, body) => handleRevokeSession(request, account, body),
  '/api/account/clear-library': (request, _response, account, body) => handleClearLibrary(request, account, body),
  '/api/account/recovery-code': (request, _response, account, body) => handleRecoveryCode(request, account, body),
  '/api/account/revoke-recovery-code': (request, _response, account) => handleRevokeRecoveryCode(request, account),
  '/api/account/change-password': (request, response, account, body) => handleChangePassword(request, response, account, body),
  '/api/account/delete': (request, response, account, body) => handleDeleteAccount(request, response, account, body),
  '/api/account/revoke-other': (request, _response, account) => handleRevokeOther(request, account),
  '/api/account/notifications-read-all': (_request, _response, account, body) => handleNotificationsReadAll(account, body),
  '/api/account/notifications-clear-read': (_request, _response, account, body) => handleNotificationsClearRead(account, body),
  '/api/account/clear-history': (_request, _response, account, body) => handleClearHistory(account, body),
  '/api/account/notifications-read': (_request, _response, account, body) => handleNotificationRead(account, body),
  '/api/account/notifications-dismiss': (_request, _response, account, body) => handleNotificationDismiss(account, body),
  '/api/account/library': (_request, _response, account, body) => handleLibraryUpdate(account, body),
  '/api/account/import': (_request, _response, account, body) => handleLibraryImport(account, body),
  '/api/account/import-mal': (_request, _response, account, body) => handleLibraryImport(account, { ...body,
    library: Object.fromEntries(['saved', 'watched', 'ratings'].filter(kind => body?.library?.[kind]).map(kind => [kind, body.library[kind]])) }),
  '/api/account/mark-episodes': (_request, _response, account, body) => handleMarkEpisodes(account, body),
  '/api/account/complete-series': (_request, _response, account, body) => handleCompleteSeries(account, body),
};

export async function accountApi(request, response, path, body) {
  if (path === '/api/account' && request.method === 'GET') return handleGetAccount(request, response);
  const canRefreshCookie = request.method === 'GET';
  const account = await currentAccount(request, canRefreshCookie ? response : null);
  if (path === '/api/account/sessions' && request.method === 'GET') {
    return handleGetSessions(request, account);
  }
  if (request.method !== 'POST') return status(405, 'Method unavailable.');
  if (Object.hasOwn(POST_ACCOUNT_HANDLERS, path)) {
    return POST_ACCOUNT_HANDLERS[path](request, response, account, body);
  }
  if (['/api/account/create', '/api/account/signin', '/api/account/reset'].includes(path)) {
    return handleAuthAction(request, response, path, body);
  }
  return status(404, 'Account action unavailable.');
}
