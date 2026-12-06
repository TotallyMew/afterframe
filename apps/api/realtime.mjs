import { randomBytes } from 'node:crypto';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_PATTERN = /^[A-Z2-9]{6}$/;
const WATCH_MEDIA_PATH_PATTERN = /^\/(?:movie\/[1-9]\d{0,9}\/watch|tv\/[1-9]\d{0,9}\/s\d{1,4}e[1-9]\d{0,3}|edition\/[\w.-]+\/watch(?:\/[\w-]+)?)$/i;
const MAX_ROOMS = 200;
const MAX_PAIRS = 200;
const ROOM_TTL_MS = 2 * 3600_000;
const PAIR_TTL_MS = 4 * 3600_000;
const DEFAULT_DISCONNECT_GRACE_MS = 15_000;
const MAX_MESSAGES = 60;

function generateCode() {
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function generateToken() {
  return randomBytes(16).toString('hex');
}

function generatePublicId() {
  return `m_${randomBytes(6).toString('hex')}`;
}

function sanitizeMediaPath(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().slice(0, 240);
  if (!trimmed) return '';
  return WATCH_MEDIA_PATH_PATTERN.test(trimmed) ? trimmed : '';
}

function projectPlaybackTime(playback, now) {
  const base = Number.isFinite(playback.currentTime) && playback.currentTime >= 0 ? playback.currentTime : 0;
  if (playback.paused) return base;
  const elapsedSec = Math.max(0, (now - playback.updatedAt) / 1000);
  const rate = Number.isFinite(playback.playbackRate) && playback.playbackRate > 0 ? playback.playbackRate : 1;
  return base + elapsedSec * rate;
}

function cleanText(value, maxLen, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen);
  return cleaned || fallback;
}

function writeSse(res, event, payload) {
  if (res.writableEnded) return false;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function broadcast(clients, event, payload) {
  for (const res of [...clients]) {
    if (!writeSse(res, event, payload)) clients.delete(res);
  }
}

export function createRealtimeHub(options = {}) {
  const disconnectGraceMs = Number.isFinite(options.disconnectGraceMs) && options.disconnectGraceMs >= 0
    ? options.disconnectGraceMs
    : DEFAULT_DISCONNECT_GRACE_MS;
  const parties = new Map();
  const pairs = new Map();

  function clearRoomTimers(room) {
    for (const member of room.members.values()) {
      if (member.disconnectTimer) {
        clearTimeout(member.disconnectTimer);
        member.disconnectTimer = null;
      }
    }
  }

  function prune() {
    const now = Date.now();
    for (const [code, room] of parties) {
      if (now - room.updatedAt > ROOM_TTL_MS && room.clients.size === 0) {
        clearRoomTimers(room);
        parties.delete(code);
      }
    }
    for (const [code, session] of pairs) {
      if (now - session.updatedAt > PAIR_TTL_MS && session.clients.size === 0) pairs.delete(code);
    }
  }

  function partySnapshot(room, now = Date.now()) {
    return {
      code: room.code,
      hostId: room.hostId,
      hostOnly: room.hostOnly,
      playback: room.playback,
      members: [...room.members.values()].map(m => ({ id: m.id, name: m.name, isHost: m.id === room.hostId })),
      messages: room.messages,
      updatedAt: room.updatedAt,
      serverNow: now,
    };
  }

  function resolveMemberByToken(room, bodyOrToken) {
    const raw = typeof bodyOrToken === 'string'
      ? bodyOrToken
      : (typeof bodyOrToken?.memberToken === 'string' ? bodyOrToken.memberToken : '');
    if (!raw) return null;
    const memberId = room.tokens.get(raw);
    return memberId ? room.members.get(memberId) ?? null : null;
  }

  function removeMember(room, memberId) {
    const member = room.members.get(memberId);
    if (!member) return false;
    if (member.disconnectTimer) {
      clearTimeout(member.disconnectTimer);
      member.disconnectTimer = null;
    }
    room.members.delete(memberId);
    room.tokens.delete(member.token);
    const now = Date.now();
    room.updatedAt = now;
    if (room.members.size === 0 && room.clients.size === 0) {
      parties.delete(room.code);
      return true;
    }
    if (room.hostId === memberId && room.members.size > 0) {
      const remaining = [...room.members.values()];
      const connected = remaining.find(m => m.connections.size > 0);
      room.hostId = (connected ?? remaining[0]).id;
    }
    broadcast(room.clients, 'members', {
      members: partySnapshot(room, now).members,
      hostId: room.hostId,
      serverNow: now,
    });
    return true;
  }

  function createParty({ hostName = 'Host', mediaPath = '', title = '', currentTime = 0, paused = true, playbackRate = 1, hostOnly = false }) {
    prune();
    if (parties.size >= MAX_ROOMS) {
      const oldest = parties.keys().next().value;
      if (oldest) {
        const oldRoom = parties.get(oldest);
        if (oldRoom) clearRoomTimers(oldRoom);
        parties.delete(oldest);
      }
    }
    let code = generateCode();
    while (parties.has(code)) code = generateCode();
    const hostId = generatePublicId();
    const hostToken = generateToken();
    const now = Date.now();
    const cleanName = cleanText(hostName, 32, 'Host');
    const cleanPath = sanitizeMediaPath(mediaPath);
    const host = {
      id: hostId,
      token: hostToken,
      name: cleanName,
      joinedAt: now,
      connections: new Set(),
      disconnectTimer: null,
    };
    const room = {
      code,
      hostId,
      hostOnly: Boolean(hostOnly),
      playback: {
        mediaPath: cleanPath,
        title: cleanText(title, 200, cleanPath ? 'Watch Party' : 'Choosing what to watch'),
        browsing: '',
        currentTime: Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0,
        paused: Boolean(paused),
        playbackRate: Number.isFinite(playbackRate) && playbackRate > 0 && playbackRate <= 4 ? playbackRate : 1,
        actorId: hostId,
        revision: 1,
        updatedAt: now,
      },
      members: new Map([[hostId, host]]),
      tokens: new Map([[hostToken, hostId]]),
      messages: [],
      clients: new Set(),
      updatedAt: now,
    };
    parties.set(code, room);
    return { code, memberId: hostId, memberToken: hostToken, room: partySnapshot(room, now) };
  }

  function getParty(code) {
    const normalized = String(code || '').trim().toUpperCase();
    if (!CODE_PATTERN.test(normalized)) return null;
    const room = parties.get(normalized);
    return room ? partySnapshot(room) : null;
  }

  function joinParty(code, displayName) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room) return null;
    const memberId = generatePublicId();
    const memberToken = generateToken();
    const name = cleanText(displayName, 32, 'Guest');
    const now = Date.now();
    room.members.set(memberId, {
      id: memberId,
      token: memberToken,
      name,
      joinedAt: now,
      connections: new Set(),
      disconnectTimer: null,
    });
    room.tokens.set(memberToken, memberId);
    room.updatedAt = now;
    const snapshot = partySnapshot(room, now);
    broadcast(room.clients, 'members', { members: snapshot.members, hostId: room.hostId, serverNow: now });
    return { code: room.code, memberId, memberToken, room: snapshot };
  }

  function leaveParty(code, memberToken) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room || !memberToken) return false;
    const member = resolveMemberByToken(room, memberToken);
    if (!member) return false;
    return removeMember(room, member.id);
  }

  function updatePartyState(code, body) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room) return { status: 404, error: 'Watch party room not found.' };
    const member = resolveMemberByToken(room, body);
    if (!member) return { status: 403, error: 'Join the room before controlling playback.' };
    const actorId = member.id;
    const isHost = actorId === room.hostId;
    if (room.hostOnly && !isHost) return { status: 403, error: 'Only the host can control playback in this room.' };

    const now = Date.now();

    // Lightweight host browsing status update while browsing Afterframe before picking a video
    const isBrowsingOnly = typeof body.browsing === 'string'
      && body.mediaPath === undefined
      && body.title === undefined
      && body.currentTime === undefined
      && body.paused === undefined
      && body.playbackRate === undefined
      && body.hostOnly === undefined
      && body.forceSync === undefined
      && body.heartbeat === undefined;
    if (isBrowsingOnly) {
      room.playback = {
        ...room.playback,
        browsing: cleanText(body.browsing, 120, ''),
      };
      room.updatedAt = now;
      broadcast(room.clients, 'browsing', { browsing: room.playback.browsing, actorId, serverNow: now });
      return { status: 200, room: partySnapshot(room, now) };
    }

    // Non-playback metadata/settings update (hostOnly toggle or hydrated title): never rewind or broadcast playback
    const isSettingsOrTitleOnly = (typeof body.hostOnly === 'boolean' || typeof body.title === 'string')
      && body.mediaPath === undefined
      && body.currentTime === undefined
      && body.paused === undefined
      && body.playbackRate === undefined
      && body.forceSync === undefined
      && body.heartbeat === undefined;
    if (isSettingsOrTitleOnly) {
      if (typeof body.hostOnly === 'boolean') {
        if (!isHost) return { status: 403, error: 'Only the host can change control permissions.' };
        room.hostOnly = body.hostOnly;
      }
      if (typeof body.title === 'string' && body.title.trim()) {
        room.playback = {
          ...room.playback,
          title: body.title.trim().slice(0, 200),
        };
      }
      room.updatedAt = now;
      broadcast(room.clients, 'settings', {
        hostOnly: room.hostOnly,
        title: room.playback.title,
        actorId,
        serverNow: now,
      });
      return { status: 200, room: partySnapshot(room, now) };
    }

    if (body.heartbeat === true) {
      if (!isHost) return { status: 403, error: 'Only the host can send heartbeats.' };
      if (typeof body.baseRevision === 'number' && body.baseRevision !== room.playback.revision) {
        return { status: 200, room: partySnapshot(room, now), ignored: true };
      }
      if (room.playback.paused) {
        return { status: 200, room: partySnapshot(room, now), ignored: true };
      }
      room.playback = {
        ...room.playback,
        currentTime: Number.isFinite(body.currentTime) && body.currentTime >= 0 ? body.currentTime : projectPlaybackTime(room.playback, now),
        playbackRate: Number.isFinite(body.playbackRate) && body.playbackRate > 0 && body.playbackRate <= 4 ? body.playbackRate : room.playback.playbackRate,
        actorId,
        updatedAt: now,
      };
      room.updatedAt = now;
      broadcast(room.clients, 'playback', {
        playback: room.playback,
        hostOnly: room.hostOnly,
        forceSync: false,
        heartbeat: true,
        serverNow: now,
      });
      return { status: 200, room: partySnapshot(room, now) };
    }

    if (typeof body.hostOnly === 'boolean' && isHost) {
      room.hostOnly = body.hostOnly;
    }

    const hasMediaPath = typeof body.mediaPath === 'string';
    const nextMediaPath = hasMediaPath
      ? (body.mediaPath === '' ? '' : sanitizeMediaPath(body.mediaPath) || room.playback.mediaPath)
      : room.playback.mediaPath;
    const nextCurrentTime = Number.isFinite(body.currentTime) && body.currentTime >= 0
      ? body.currentTime
      : projectPlaybackTime(room.playback, now);
    room.playback = {
      mediaPath: nextMediaPath,
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : room.playback.title,
      browsing: nextMediaPath ? '' : (typeof body.browsing === 'string' ? cleanText(body.browsing, 120, '') : room.playback.browsing),
      currentTime: nextCurrentTime,
      paused: typeof body.paused === 'boolean' ? body.paused : room.playback.paused,
      playbackRate: Number.isFinite(body.playbackRate) && body.playbackRate > 0 && body.playbackRate <= 4 ? body.playbackRate : room.playback.playbackRate,
      actorId,
      revision: (room.playback.revision || 1) + 1,
      updatedAt: now,
    };
    room.updatedAt = now;
    broadcast(room.clients, 'playback', {
      playback: room.playback,
      hostOnly: room.hostOnly,
      forceSync: Boolean(body.forceSync),
      heartbeat: false,
      serverNow: now,
    });
    return { status: 200, room: partySnapshot(room, now) };
  }

  function requestPartyResync(code, body) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room) return { status: 404, error: 'Watch party room not found.' };
    const member = resolveMemberByToken(room, body);
    if (!member) return { status: 403, error: 'Join the room to request a resync.' };
    const now = Date.now();
    room.updatedAt = now;
    broadcast(room.clients, 'resync-request', {
      requesterId: member.id,
      hostId: room.hostId,
      requestedAt: now,
      serverNow: now,
    });
    return { status: 200, ok: true, room: partySnapshot(room, now) };
  }

  function postPartyChat(code, body) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room) return { status: 404, error: 'Watch party room not found.' };
    const member = resolveMemberByToken(room, body);
    if (!member) return { status: 403, error: 'Join the room to send messages.' };
    const text = cleanText(body?.text, 280);
    const reaction = cleanText(body?.reaction, 8);
    if (!text && !reaction) return { status: 400, error: 'Enter a message or reaction.' };

    const entry = {
      id: generateToken().slice(0, 12),
      memberId: member.id,
      name: member.name,
      text: text || undefined,
      reaction: reaction || undefined,
      at: Date.now(),
    };
    room.messages = [...room.messages.slice(-(MAX_MESSAGES - 1)), entry];
    room.updatedAt = entry.at;
    broadcast(room.clients, reaction && !text ? 'reaction' : 'chat', entry);
    return { status: 200, message: entry };
  }

  function subscribeParty(code, request, response, memberToken = '') {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room) return false;
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    });
    room.clients.add(response);
    const member = memberToken ? resolveMemberByToken(room, memberToken) : null;
    if (member) {
      if (member.disconnectTimer) {
        clearTimeout(member.disconnectTimer);
        member.disconnectTimer = null;
      }
      member.connections.add(response);
    }
    writeSse(response, 'snapshot', partySnapshot(room));
    const keepalive = setInterval(() => {
      if (!response.writableEnded) response.write(': ping\n\n');
    }, 25_000);
    keepalive.unref();
    request.once('close', () => {
      clearInterval(keepalive);
      room.clients.delete(response);
      if (member) {
        member.connections.delete(response);
        if (member.connections.size === 0 && room.members.has(member.id)) {
          if (disconnectGraceMs === 0) {
            removeMember(room, member.id);
          } else {
            member.disconnectTimer = setTimeout(() => {
              member.disconnectTimer = null;
              if (member.connections.size === 0 && room.members.has(member.id)) {
                removeMember(room, member.id);
              }
            }, disconnectGraceMs);
            member.disconnectTimer.unref?.();
          }
        }
      }
    });
    return true;
  }

  // --- TV Pairing & Phone-as-Remote (#39 & #58) ---
  function createPairSession() {
    prune();
    if (pairs.size >= MAX_PAIRS) {
      const oldest = pairs.keys().next().value;
      if (oldest) pairs.delete(oldest);
    }
    let code = generateCode();
    while (pairs.has(code)) code = generateCode();
    const now = Date.now();
    const tvToken = generateToken();
    const session = {
      code,
      tvToken,
      paired: false,
      nowPlaying: {
        path: '/',
        title: 'Afterframe TV',
        mediaKey: '',
        paused: true,
        isPlaying: false,
        focusedLabel: '',
        focusedKind: '',
        screenItems: [],
      },
      clients: new Set(),
      updatedAt: now,
    };
    pairs.set(code, session);
    return { code, tvToken, expiresAt: now + PAIR_TTL_MS };
  }

  function getPairSession(code) {
    const normalized = String(code || '').trim().toUpperCase();
    const session = CODE_PATTERN.test(normalized) ? pairs.get(normalized) : null;
    if (!session) return null;
    return {
      code: session.code,
      paired: session.paired,
      nowPlaying: session.nowPlaying,
      updatedAt: session.updatedAt,
    };
  }

  function updatePairNowPlaying(code, body) {
    const normalized = String(code || '').trim().toUpperCase();
    const session = CODE_PATTERN.test(normalized) ? pairs.get(normalized) : null;
    if (!session) return null;
    if (typeof body?.tvToken !== 'string' || body.tvToken !== session.tvToken) return { forbidden: true };
    const rawScreenItems = Array.isArray(body.screenItems) ? body.screenItems : null;
    const screenItems = rawScreenItems
      ? rawScreenItems
        .filter(item => item && typeof item.label === 'string' && typeof item.href === 'string' && item.href.startsWith('/'))
        .slice(0, 12)
        .map(item => ({
          label: cleanText(item.label, 80, 'Item'),
          kind: cleanText(item.kind, 24, 'Title'),
          href: item.href.slice(0, 240),
        }))
      : session.nowPlaying.screenItems;
    session.nowPlaying = {
      path: typeof body.path === 'string' && body.path.startsWith('/') ? body.path.slice(0, 240) : session.nowPlaying.path,
      title: typeof body.title === 'string' ? cleanText(body.title, 200, session.nowPlaying.title) : session.nowPlaying.title,
      mediaKey: typeof body.mediaKey === 'string' ? body.mediaKey.slice(0, 120) : session.nowPlaying.mediaKey,
      paused: typeof body.paused === 'boolean' ? body.paused : session.nowPlaying.paused,
      isPlaying: typeof body.isPlaying === 'boolean' ? body.isPlaying : session.nowPlaying.isPlaying,
      focusedLabel: typeof body.focusedLabel === 'string' ? cleanText(body.focusedLabel, 140, '') : session.nowPlaying.focusedLabel,
      focusedKind: typeof body.focusedKind === 'string' ? cleanText(body.focusedKind, 40, '') : session.nowPlaying.focusedKind,
      screenItems,
    };
    session.updatedAt = Date.now();
    broadcast(session.clients, 'state', {
      code: session.code,
      paired: session.paired,
      nowPlaying: session.nowPlaying,
      updatedAt: session.updatedAt,
    });
    return { ok: true, nowPlaying: session.nowPlaying };
  }

  function sendPairCommand(code, body) {
    const normalized = String(code || '').trim().toUpperCase();
    const session = CODE_PATTERN.test(normalized) ? pairs.get(normalized) : null;
    if (!session) return { status: 404, error: 'TV pairing code not found or expired.' };
    const allowedTypes = new Set(['navigate', 'dpad', 'playback', 'back', 'home', 'pair', 'scroll']);
    const type = typeof body?.type === 'string' ? body.type : '';
    if (!allowedTypes.has(type)) return { status: 400, error: 'Unknown remote command.' };
    session.paired = true;
    session.updatedAt = Date.now();
    const command = {
      type,
      action: typeof body.action === 'string' ? body.action.slice(0, 40) : undefined,
      href: typeof body.href === 'string' && body.href.startsWith('/') ? body.href.slice(0, 240) : undefined,
      at: session.updatedAt,
    };
    broadcast(session.clients, 'command', command);
    return { status: 200, ok: true, nowPlaying: session.nowPlaying };
  }

  function subscribePair(code, request, response) {
    const normalized = String(code || '').trim().toUpperCase();
    const session = CODE_PATTERN.test(normalized) ? pairs.get(normalized) : null;
    if (!session) return false;
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    });
    session.clients.add(response);
    writeSse(response, 'status', { code: session.code, paired: session.paired });
    writeSse(response, 'state', {
      code: session.code,
      paired: session.paired,
      nowPlaying: session.nowPlaying,
      updatedAt: session.updatedAt,
    });
    const keepalive = setInterval(() => {
      if (!response.writableEnded) response.write(': ping\n\n');
    }, 25_000);
    keepalive.unref();
    request.once('close', () => {
      clearInterval(keepalive);
      session.clients.delete(response);
    });
    return true;
  }

  return {
    createParty,
    getParty,
    joinParty,
    leaveParty,
    updatePartyState,
    requestPartyResync,
    postPartyChat,
    subscribeParty,
    createPairSession,
    getPairSession,
    updatePairNowPlaying,
    sendPairCommand,
    subscribePair,
  };
}

export const realtimeHub = createRealtimeHub();
