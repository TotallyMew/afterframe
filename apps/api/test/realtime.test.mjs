import assert from 'node:assert/strict';
import test from 'node:test';
import { createRealtimeHub } from '../realtime.mjs';

test('Watch Party hub creates rooms, enforces hostOnly controls, and records chat messages', () => {
  const hub = createRealtimeHub();
  const created = hub.createParty({ hostName: 'Alice', mediaPath: '/movie/1/watch', title: 'Dune', hostOnly: true });
  assert.match(created.code, /^[A-Z2-9]{6}$/);
  assert.equal(created.room.members.length, 1);

  const joined = hub.joinParty(created.code, 'Bob');
  assert.ok(joined);
  assert.equal(joined.room.members.length, 2);

  const blocked = hub.updatePartyState(created.code, { memberId: joined.memberId, paused: false, currentTime: 42 });
  assert.equal(blocked.status, 403);

  const allowed = hub.updatePartyState(created.code, { memberId: created.memberId, paused: false, currentTime: 42 });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.room.playback.paused, false);
  assert.equal(allowed.room.playback.currentTime, 42);

  const chat = hub.postPartyChat(created.code, { memberId: joined.memberId, text: 'Ready!' });
  assert.equal(chat.status, 200);
  assert.equal(chat.message.name, 'Bob');
  assert.equal(hub.getParty(created.code)?.messages.length, 1);
});

test('Watch Party hub supports creating an empty lobby room, live browsing status, and syncing when host clicks play', () => {
  const hub = createRealtimeHub();
  const lobby = hub.createParty({ hostName: 'Alex' });
  assert.equal(lobby.room.playback.mediaPath, '');
  assert.equal(lobby.room.playback.title, 'Choosing what to watch');

  const browsing = hub.updatePartyState(lobby.code, {
    memberId: lobby.memberId,
    browsing: 'Severance',
  });
  assert.equal(browsing.status, 200);
  assert.equal(browsing.room.playback.browsing, 'Severance');
  assert.equal(browsing.room.playback.mediaPath, '');

  const picked = hub.updatePartyState(lobby.code, {
    memberId: lobby.memberId,
    mediaPath: '/tv/95396/s1e1',
    title: 'Severance · S1 E1',
    currentTime: 0,
    paused: false,
  });
  assert.equal(picked.status, 200);
  assert.equal(picked.room.playback.mediaPath, '/tv/95396/s1e1');
  assert.equal(picked.room.playback.browsing, '');
  assert.equal(picked.room.playback.title, 'Severance · S1 E1');

  const guest = hub.joinParty(lobby.code, 'Maya');
  assert.ok(guest);
  assert.equal(hub.requestPartyResync(lobby.code, { memberId: 'invalid' }).status, 403);
  const resync = hub.requestPartyResync(lobby.code, { memberId: guest.memberId });
  assert.equal(resync.status, 200);
  assert.equal(resync.ok, true);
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
