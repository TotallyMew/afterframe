import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import pg from 'pg';
import { migrateAccounts } from '../accounts/account-migrations.mjs';

const prevDb = process.env.AFTERFRAME_DB;
const prevPg = process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
process.env.AFTERFRAME_DB = ':memory:';
if (process.env.AFTERFRAME_TEST_POSTGRES_URL) process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = process.env.AFTERFRAME_TEST_POSTGRES_URL;
else delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { accountApi } = await import('../accounts/accounts.mjs');
if (prevDb === undefined) delete process.env.AFTERFRAME_DB; else process.env.AFTERFRAME_DB = prevDb;
if (prevPg === undefined) delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL; else process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = prevPg;

function makeRes() {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    setHeader(name, value) {
      if (String(name).toLowerCase() === 'set-cookie') {
        const raw = Array.isArray(value) ? value[0] : value;
        cookie = String(raw).split(';')[0];
      }
    },
  };
}

test('paired playback validates both entries, preserves newer progress and applies fresh history', async t => {
  const res = makeRes();
  const created = await accountApi({ method: 'POST', headers: {}, socket: { remoteAddress: '10.20.0.99' } },
    res, '/api/account/create', { username: 'checkpoint-user', password: 'strong-password-1' });
  const accountId = created.body.account.id;
  const headers = { cookie: res.cookie };
  const post = data => accountApi({ method: 'POST', headers }, makeRes(), '/api/account/library', { accountId, ...data });
  const load = () => accountApi({ method: 'GET', headers }, makeRes(), '/api/account');
  const read = async () => (await load()).body.library;
  const item = { key: 'tv-42', type: 'tv', id: 42, title: 'Test' };
  const key = 'tv-42/cinesrc-s1e1';
  const at = Date.now() - 5000;
  const progress = { kind: 'progress', key, at, value: { item, time: 23, duration: 100, updated: at } };
  const history = { kind: 'history', key: crypto.randomUUID(), at, value: {
    ...progress.value, mediaKey: key, coverage: 22, completed: false, started: at - 23000,
  } };
  assert.equal((await post({ playback: [progress, { ...history, key: 'bad' }] })).code, 400);
  assert.equal((await post({ playback: [progress, progress] })).code, 400);
  assert.equal((await post({ accountId: accountId + 1, playback: [progress, history] })).code, 409);
  assert.equal((await read()).progress[key], undefined);
  assert.equal((await post({ playback: [progress, history] })).body.stale, false);
  const first = await read();
  assert.equal(first.progress[key].time, 23);
  assert.equal(first.history[history.key].coverage, 22);
  const snapshot = await load();
  assert.equal(snapshot.body.account.storage.rows, 2);
  assert.equal(snapshot.body.account.storage.bytes,
    Buffer.byteLength(JSON.stringify(first.progress[key])) + Buffer.byteLength(JSON.stringify(first.history[history.key])));
  const unchanged = await accountApi({ method: 'GET', headers: { ...headers, 'if-none-match': snapshot.headers.etag } }, makeRes(), '/api/account');
  assert.equal(unchanged.code, 304);
  const sync = cursor => accountApi({ method: 'GET', headers: { ...headers, 'x-library-revision': cursor } }, makeRes(), '/api/account');
  const initial = (await sync('initial')).body;
  assert.equal(initial.partial, false);
  assert.deepEqual(initial.library, snapshot.body.library);
  // Retry the same data with a newer checkpoint time. Older writes must
  // still be rejected without forcing another download of either section.
  const retry = [progress, history].map(edit => ({ ...edit, at: at + 500 }));
  assert.equal((await post({ playback: retry })).body.stale, false);
  assert.equal((await post({ ...progress, at: at + 250, value: null })).body.stale, true);
  const query = process.env.AFTERFRAME_TEST_POSTGRES_URL && t.mock.method(pg.Client.prototype, 'query');
  assert.deepEqual((await sync(initial.cursor)).body.library, {});
  if (query) {
    assert.equal(query.mock.callCount(), 1, 'Unchanged account refresh needs one PostgreSQL query');
    query.mock.restore();
  }
  assert.equal((await sync('v1:99999:0:1')).body.partial, false);
  await post({ ...progress, value: null, at: at + 1000 });
  const delta = (await sync(initial.cursor)).body;
  assert.equal(delta.partial, true);
  assert.deepEqual(Object.keys(delta.library), ['progress']);
  assert.deepEqual(Object.keys(delta.library.progress), []);
  assert.deepEqual({ ...initial.library, ...delta.library }, await read());
  const next = { ...history, at: at + 2000, value: { ...history.value, updated: at + 2000, coverage: 25 } };
  assert.equal((await post({ playback: [progress, next] })).body.stale, true);
  const latest = await read();
  assert.equal(latest.progress[key], undefined);
  assert.equal(latest.history[history.key].coverage, 25);
  assert.equal((await load()).body.account.storage.rows, 1);
});

test('signup recovery code, profile customization, username rename, sessions, clear-library, and synced reader preferences', async () => {
  const res1 = makeRes();
  const created = await accountApi(
    {
      method: 'POST',
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' },
      socket: { remoteAddress: '10.20.0.1' },
    },
    res1,
    '/api/account/create',
    { username: 'profile-user', password: 'strong-password-1', includeRecoveryCode: true },
  );
  assert.equal(created.code, 201);
  assert.match(created.body.recoveryCode, /^[a-f0-9]{48}$/);
  assert.ok(Number.isFinite(created.body.recoveryExpiresAt));
  assert.equal(created.body.account.avatarColor, 'ember');
  assert.equal(created.body.account.displayName, null);
  assert.equal(created.body.account.recoveryCode.active, true);
  assert.equal(created.body.account.sessionCount, 1);
  assert.ok(created.body.account.storage.maxRows >= 25_000);
  const cookie1 = res1.cookie;
  const accountId = created.body.account.id;

  // Second device sign-in
  const res2 = makeRes();
  const second = await accountApi(
    {
      method: 'POST',
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1' },
      socket: { remoteAddress: '10.20.0.2' },
    },
    res2,
    '/api/account/signin',
    { username: 'profile-user', password: 'strong-password-1' },
  );
  assert.equal(second.code, 200);
  assert.equal(second.body.account.sessionCount, 2);
  const cookie2 = res2.cookie;

  // List active sessions
  const sessionsRes = await accountApi({ method: 'GET', headers: { cookie: cookie1 } }, makeRes(), '/api/account/sessions');
  assert.equal(sessionsRes.code, 200);
  assert.equal(sessionsRes.body.sessions.length, 2);
  const currentSess = sessionsRes.body.sessions.find(s => s.current);
  const otherSess = sessionsRes.body.sessions.find(s => !s.current);
  assert.ok(currentSess && otherSess);
  assert.equal(currentSess.device, 'Chrome on Windows');
  assert.equal(otherSess.device, 'Safari on iOS');

  // Cannot revoke current session via revoke-session
  const revokeSelf = await accountApi(
    { method: 'POST', headers: { cookie: cookie1 } },
    makeRes(),
    '/api/account/revoke-session',
    { sessionId: currentSess.id },
  );
  assert.equal(revokeSelf.code, 400);

  // Revoking other session invalidates cookie2 while keeping cookie1
  const revokeOther = await accountApi(
    { method: 'POST', headers: { cookie: cookie1 } },
    makeRes(),
    '/api/account/revoke-session',
    { sessionId: otherSess.id },
  );
  assert.equal(revokeOther.code, 200);
  assert.equal(revokeOther.body.revoked, true);
  const checkRevoked = await accountApi({ method: 'GET', headers: { cookie: cookie2 } }, makeRes(), '/api/account');
  assert.equal(checkRevoked.body.account, null);

  // Update displayName and avatarColor
  const beforeEtag = (await accountApi({ method: 'GET', headers: { cookie: cookie1 } }, makeRes(), '/api/account')).headers.etag;
  const prof = await accountApi(
    { method: 'POST', headers: { cookie: cookie1 } },
    makeRes(),
    '/api/account/profile',
    { displayName: 'Augustas', avatarColor: 'sage' },
  );
  assert.equal(prof.code, 200);
  assert.equal(prof.body.account.displayName, 'Augustas');
  assert.equal(prof.body.account.avatarColor, 'sage');
  const afterEtag = (await accountApi({ method: 'GET', headers: { cookie: cookie1 } }, makeRes(), '/api/account')).headers.etag;
  assert.notEqual(afterEtag, beforeEtag);

  // Username rename requires password and succeeds with correct password
  const renameNoPwd = await accountApi(
    { method: 'POST', headers: { cookie: cookie1 } },
    makeRes(),
    '/api/account/profile',
    { username: 'renamed-user' },
  );
  assert.equal(renameNoPwd.code, 400);

  const renameOk = await accountApi(
    { method: 'POST', headers: { cookie: cookie1 }, socket: { remoteAddress: '10.20.0.1' } },
    makeRes(),
    '/api/account/profile',
    { username: 'renamed-user', password: 'strong-password-1' },
  );
  assert.equal(renameOk.code, 200);
  assert.equal(renameOk.body.account.username, 'renamed-user');

  // Synced reader, caption, and libraryViewMode preferences validate cleanly
  for (const [key, value] of [
    ['readerLayout', 'scroll'],
    ['readerDirection', 'rtl'],
    ['readerFit', 'width'],
    ['readerProgress', 'bottom'],
    ['readerDim', 25],
    ['readerGrayscale', true],
    ['readerOled', true],
    ['captionSize', 'large'],
    ['captionBg', 'translucent'],
    ['libraryViewMode', 'list'],
  ]) {
    const upd = await accountApi(
      { method: 'POST', headers: { cookie: cookie1 } },
      makeRes(),
      '/api/account/library',
      { accountId, kind: 'preferences', key, value, at: Date.now() },
    );
    assert.equal(upd.code, 200, `Expected preference ${key} to succeed`);
  }

  // Invalid reader preference rejected
  const badPref = await accountApi(
    { method: 'POST', headers: { cookie: cookie1 } },
    makeRes(),
    '/api/account/library',
    { accountId, kind: 'preferences', key: 'readerLayout', value: 'invalid', at: Date.now() },
  );
  assert.equal(badPref.code, 400);

  // Save a title, then clear library while keeping preferences
  const savedRes = await accountApi(
    { method: 'POST', headers: { cookie: cookie1 } },
    makeRes(),
    '/api/account/library',
    {
      accountId,
      kind: 'saved',
      key: 'movie-42',
      value: { key: 'movie-42', id: 42, type: 'movie', title: 'Test Movie', added: Date.now(), watchStatus: 'planned' },
      at: Date.now(),
    },
  );
  assert.equal(savedRes.code, 200);

  const cleared = await accountApi(
    { method: 'POST', headers: { cookie: cookie1 }, socket: { remoteAddress: '10.20.0.1' } },
    makeRes(),
    '/api/account/clear-library',
    { password: 'strong-password-1', keepPreferences: true },
  );
  assert.equal(cleared.code, 200);
  assert.deepEqual(Object.keys(cleared.body.library.saved), []);
  assert.equal(cleared.body.library.preferences.readerLayout, 'scroll');
  assert.equal(cleared.body.library.preferences.libraryViewMode, 'list');
});

test('SQLite v2 -> v3 migration adds account profile & session columns and backfills session IDs', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, salt TEXT NOT NULL, password_hash TEXT NOT NULL);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE library (account_id INTEGER NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (account_id, kind, key));
    CREATE TABLE recovery_codes (account_id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL, expires INTEGER);
    INSERT INTO accounts (id, username, salt, password_hash) VALUES (1, 'legacy', 's', 'h');
    INSERT INTO sessions (token_hash, account_id, expires) VALUES ('tokhash', 1, 9999999999999);
    PRAGMA user_version = 2;
  `);
  migrateAccounts(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  const sess = db.prepare('SELECT id, device, created_at, last_seen FROM sessions WHERE token_hash = ?').get('tokhash');
  assert.match(sess.id, /^[a-f0-9]{32}$/);
  const accCols = db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name);
  assert.ok(accCols.includes('created_at') && accCols.includes('display_name') && accCols.includes('avatar_color'));
  db.close();
});
