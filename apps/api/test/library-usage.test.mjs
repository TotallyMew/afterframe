import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openAccountStorage } from '../accounts/account-storage.mjs';

process.env.AFTERFRAME_DB = ':memory:';
if (process.env.AFTERFRAME_TEST_POSTGRES_URL) process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = process.env.AFTERFRAME_TEST_POSTGRES_URL;
else delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;

test('quota totals follow UTF-8 bytes, updates, rollback, clear and cascade without counting notifications', async t => {
  const db = await openAccountStorage();
  t.after(() => db.close());
  const { id } = await db.prepare("INSERT INTO accounts(username,salt,password_hash) VALUES (?, 'test', 'test') RETURNING id")
    .get('quota-' + crypto.randomUUID());
  const write = db.prepare(`INSERT INTO library(account_id,kind,key,value) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id,kind,key) DO UPDATE SET value = excluded.value`);
  const usage = db.prepare('SELECT total, bytes FROM library_usage WHERE account_id = ?');
  const check = async (count, bytes) => {
    const row = await usage.get(id);
    assert.deepEqual([Number(row?.total ?? 0), Number(row?.bytes ?? 0)], [count, bytes]);
  };
  await write.run(id, 'notifications', 'notice', '{}');
  await check(0, 0);
  await write.run(id, 'progress', 'tv-1', '"日本"');
  await write.run(id, 'history', 'one', 'true');
  await check(2, 12);
  await write.run(id, 'progress', 'tv-1', '"a"');
  await check(2, 7);
  await assert.rejects(db.transaction(async () => {
    await write.run(id, 'history', 'one', '"🎬"');
    await check(2, 9);
    throw new Error('test rollback');
  }), /test rollback/);
  await check(2, 7);
  await db.prepare('DELETE FROM library WHERE account_id = ?').run(id);
  await check(0, 0);
  await write.run(id, 'watched', 'tv-1', '{}');
  await db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  assert.equal((await usage.get(id)) == null, true);
});
