import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createRealtimeHub } from '../realtime.mjs';

function makeFakeSseClient() {
  const req = new EventEmitter();
  const events = [];
  const res = {
    writableEnded: false,
    writeHead() {},
    write(chunk) {
      events.push(String(chunk));
      return true;
    },
  };
  return { req, res, events };
}

test('Watch Party hub creates rooms, enforces token auth and hostOnly controls, and records chat messages', () => {
  const hub = createRealtimeHub();
  const created = hub.createParty({ hostName: 'Alice', mediaPath: '/movie/1/watch', title: 'Dune', hostOnly: true });
  assert.match(created.code, /^[A-Z2-9]{6}$/);
  assert.equal(created.room.members.length, 1);
  assert.ok(created.memberToken && created.memberToken !== created.memberId);
  assert.equal(typeof created.room.serverNow, 'number');
  // Member snapshot must never leak secret tokens
  assert.equal('token' in created.room.members[0], false);

  const joined = hub.joinParty(created.code, 'Bob');
  assert.ok(joined);
  assert.equal(joined.room.members.length, 2);
  assert.ok(joined.memberToken && joined.memberToken !== joined.memberId);

  // Public hostId must NOT authorize playback control (prevents impersonation)
  const spoofed = hub.updatePartyState(created.code, { memberToken: created.room.hostId, paused: false, currentTime: 42 });
  assert.equal(spoofed.status, 403);

  const blocked = hub.updatePartyState(created.code, { memberToken: joined.memberToken, paused: false, currentTime: 42 });
  assert.equal(blocked.status, 403);

  const allowed = hub.updatePartyState(created.code, { memberToken: created.memberToken, paused: false, currentTime: 42 });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.room.playback.paused, false);
  assert.equal(allowed.room.playback.currentTime, 42);
  assert.equal(allowed.room.playback.revision, 2);

  const chat = hub.postPartyChat(created.code, { memberToken: joined.memberToken, text: 'Ready!' });
  assert.equal(chat.status, 200);
  assert.equal(chat.message.name, 'Bob');
  assert.equal(hub.getParty(created.code)?.messages.length, 1);
});

test('Watch Party hub supports empty lobby, browsing status, settings updates without playback rewind, and stale heartbeat rejection', () => {
  const hub = createRealtimeHub();
  const lobby = hub.createParty({ hostName: 'Alex' });
  assert.equal(lobby.room.playback.mediaPath, '');
  assert.equal(lobby.room.playback.title, 'Choosing what to watch');

  const browsing = hub.updatePartyState(lobby.code, {
    memberToken: lobby.memberToken,
    browsing: 'Severance',
  });
  assert.equal(browsing.status, 200);
  assert.equal(browsing.room.playback.browsing, 'Severance');
  assert.equal(browsing.room.playback.mediaPath, '');

  // Protocol-relative URL must be rejected
  const badPath = hub.updatePartyState(lobby.code, {
    memberToken: lobby.memberToken,
    mediaPath: '//evil.example/phish',
  });
  assert.equal(badPath.room.playback.mediaPath, '');

  const picked = hub.updatePartyState(lobby.code, {
    memberToken: lobby.memberToken,
    mediaPath: '/tv/95396/s1e1',
    title: 'Severance · S1 E1',
    currentTime: 100,
    paused: false,
  });
  assert.equal(picked.status, 200);
  assert.equal(picked.room.playback.mediaPath, '/tv/95396/s1e1');
  assert.equal(picked.room.playback.browsing, '');
  assert.equal(picked.room.playback.title, 'Severance · S1 E1');
  const revPlaying = picked.room.playback.revision;
  const playingUpdatedAt = picked.room.playback.updatedAt;

  const guest = hub.joinParty(lobby.code, 'Maya');
  assert.ok(guest);

  // Subscribe guest to verify settings toggle does NOT broadcast a playback rewind event
  const guestSse = makeFakeSseClient();
  assert.equal(hub.subscribeParty(lobby.code, guestSse.req, guestSse.res, guest.memberToken), true);
  guestSse.events.length = 0;

  const toggled = hub.updatePartyState(lobby.code, { memberToken: lobby.memberToken, hostOnly: true });
  assert.equal(toggled.status, 200);
  assert.equal(toggled.room.hostOnly, true);
  assert.equal(toggled.room.playback.updatedAt, playingUpdatedAt);
  assert.ok(guestSse.events.some(chunk => chunk.startsWith('event: settings\n')));
  assert.equal(guestSse.events.some(chunk => chunk.startsWith('event: playback\n')), false);

  // Re-enable all-control so guest can pause
  hub.updatePartyState(lobby.code, { memberToken: lobby.memberToken, hostOnly: false });
  const guestPaused = hub.updatePartyState(lobby.code, {
    memberToken: guest.memberToken,
    currentTime: 108,
    paused: true,
  });
  assert.equal(guestPaused.status, 200);
  assert.equal(guestPaused.room.playback.paused, true);
  assert.equal(guestPaused.room.playback.revision, revPlaying + 1);

  // Host sends a stale heartbeat carrying old baseRevision — must be ignored and must NOT unpause
  const staleHeartbeat = hub.updatePartyState(lobby.code, {
    memberToken: lobby.memberToken,
    currentTime: 106,
    paused: false,
    heartbeat: true,
    baseRevision: revPlaying,
  });
  assert.equal(staleHeartbeat.status, 200);
  assert.equal(staleHeartbeat.ignored, true);
  assert.equal(staleHeartbeat.room.playback.paused, true);
  assert.equal(staleHeartbeat.room.playback.currentTime, 108);

  // Even a current-revision heartbeat while room is paused must be ignored
  const pausedHeartbeat = hub.updatePartyState(lobby.code, {
    memberToken: lobby.memberToken,
    currentTime: 108,
    heartbeat: true,
    baseRevision: guestPaused.room.playback.revision,
  });
  assert.equal(pausedHeartbeat.ignored, true);

  assert.equal(hub.requestPartyResync(lobby.code, { memberToken: 'invalid' }).status, 403);
  const resync = hub.requestPartyResync(lobby.code, { memberToken: guest.memberToken });
  assert.equal(resync.status, 200);
  assert.equal(resync.ok, true);

  guestSse.req.emit('close');
});

test('Watch Party hub removes disconnected host after grace period and transfers host automatically', async () => {
  const hub = createRealtimeHub({ disconnectGraceMs: 25 });
  const created = hub.createParty({ hostName: 'Alice', mediaPath: '/movie/1/watch', title: 'Dune', hostOnly: true });
  const joined = hub.joinParty(created.code, 'Bob');
  assert.ok(joined);

  const hostSse = makeFakeSseClient();
  const guestSse = makeFakeSseClient();
  hub.subscribeParty(created.code, hostSse.req, hostSse.res, created.memberToken);
  hub.subscribeParty(created.code, guestSse.req, guestSse.res, joined.memberToken);

  // Simulate host closing tab
  hostSse.req.emit('close');
  await new Promise(resolve => setTimeout(resolve, 60));

  const updated = hub.getParty(created.code);
  assert.ok(updated);
  assert.equal(updated.members.length, 1);
  assert.equal(updated.hostId, joined.memberId);
  assert.equal(updated.members[0].isHost, true);

  // Bob can now control playback even in hostOnly mode
  const bobControl = hub.updatePartyState(created.code, {
    memberToken: joined.memberToken,
    paused: false,
    currentTime: 12,
  });
  assert.equal(bobControl.status, 200);
  assert.equal(bobControl.room.playback.paused, false);

  guestSse.req.emit('close');
});

test('TV pairing hub creates codes, tracks now-playing with tvToken guard, and relays remote commands', () => {
  const hub = createRealtimeHub();
  const pair = hub.createPairSession();
  assert.match(pair.code, /^[A-Z2-9]{6}$/);

  const badToken = hub.updatePairNowPlaying(pair.code, { tvToken: 'wrong', title: 'Hack' });
  assert.deepEqual(badToken, { forbidden: true });

  const updated = hub.updatePairNowPlaying(pair.code, { tvToken: pair.tvToken, path: '/tv/10', title: 'Severance', mediaKey: 'tv-10' });
  assert.equal(updated.ok, true);

  const cmd = hub.sendPairCommand(pair.code, { type: 'dpad', action: 'right' });
  assert.equal(cmd.status, 200);
  assert.equal(hub.getPairSession(pair.code)?.paired, true);
  assert.equal(hub.getPairSession(pair.code)?.nowPlaying.title, 'Severance');
});
