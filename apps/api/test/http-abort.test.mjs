import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { fetchPinnedHttps } from '../http-client.mjs';

test('a timeout that expires before a pinned request starts rejects without an unhandled request error', async () => {
  const controller = new AbortController();
  const reason = new DOMException('Timed out during DNS lookup', 'TimeoutError');
  controller.abort(reason);
  let ended = false;
  const req = Object.assign(new EventEmitter(), {
    destroy(error) { queueMicrotask(() => req.emit('error', error)); return req; },
    end() { ended = true; },
  });
  await assert.rejects(fetchPinnedHttps(new URL('https://example.com/subtitles'), { signal: controller.signal },
    { address: '93.184.216.34', family: 4 }, /** @type {any} */ (() => req)), error => error === reason);
  assert.equal(ended, false);
});
