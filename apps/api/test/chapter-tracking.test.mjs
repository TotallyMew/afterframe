import assert from 'node:assert/strict';
import { test } from 'node:test';
process.env.AFTERFRAME_DB = ':memory:';
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { accountApi, readLibrary, closeAccountStorage } = await import('../accounts/accounts.mjs');

test('chapter read marks survive account storage, retain unread overrides, and reject invalid keys and values', async t => {
  t.after(() => closeAccountStorage());
  let cookie;
  const response = { setHeader(_name, value) { cookie = value.split(';')[0]; } };
  const call = (path, body) => accountApi({ method: 'POST', headers: { cookie } }, response, `/api/account/${path}`, body);
  const created = await call('create', { username: 'chapter-tracking-fixture', password: 'fixture-password-only' });
  const item = { type: 'comic', id: '00000000-0000-0000-0000-000000000001', title: 'Chapter fixture' };
  item.key = `comic-${item.id}`;
  const result = await call('library', { accountId: created.body.account.id, kind: 'reading', key: item.key, at: Date.now(), value: {
    item, chapter: '00000000-0000-0000-0000-000000000002', label: 'Chapter 1', language: 'en', page: 1, listPage: 1, updated: Date.now(),
    chapterMarks: { 'n:1': true, 'n:1.5': false, 'id:bonus': true, invalid: true, 'n:2': 'yes' },
  } });
  assert.equal(result.code, 200);
  assert.deepEqual((await readLibrary(created.body.account.id)).reading[item.key].chapterMarks, { 'n:1': true, 'n:1.5': false, 'id:bonus': true });
});
