import { randomBytes } from 'node:crypto';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_PATTERN = /^[A-Z2-9]{6}$/;
const MAX_ROOMS = 200;
const MAX_PAIRS = 200;
const ROOM_TTL_MS = 2 * 3600_000;
const PAIR_TTL_MS = 4 * 3600_000;
const MAX_MESSAGES = 60;

function generateCode() {
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function generateToken() {
  return randomBytes(12).toString('hex');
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

export function createRealtimeHub() {
  const parties = new Map();
  const pairs = new Map();

  function prune() {
    const now = Date.now();
    for (const [code, room] of parties) {
      if (now - room.updatedAt > ROOM_TTL_MS && room.clients.size === 0) parties.delete(code);
    }
    for (const [code, session] of pairs) {
      if (now - session.updatedAt > PAIR_TTL_MS && session.clients.size === 0) pairs.delete(code);
    }
  }

  function partySnapshot(room) {
    return {
      code: room.code,
      hostId: room.hostId,
      hostOnly: room.hostOnly,
      playback: room.playback,
      members: [...room.members.values()].map(m => ({ id: m.id, name: m.name, isHost: m.id === room.hostId })),
      messages: room.messages,
      updatedAt: room.updatedAt,
    };
  }

  function createParty({ hostName = 'Host', mediaPath = '', title = '', currentTime = 0, paused = true, playbackRate = 1, hostOnly = false }) {
    prune();
    if (parties.size >= MAX_ROOMS) {
      const oldest = parties.keys().next().value;
      if (oldest) parties.delete(oldest);
    }
    let code = generateCode();
    while (parties.has(code)) code = generateCode();
    const hostId = generateToken();
    const now = Date.now();
    const cleanName = cleanText(hostName, 32, 'Host');
    const cleanPath = typeof mediaPath === 'string' && mediaPath.startsWith('/') ? mediaPath.slice(0, 240) : '';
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
        updatedAt: now,
      },
      members: new Map([[hostId, { id: hostId, name: cleanName, joinedAt: now }]]),
      messages: [],
      clients: new Set(),
      updatedAt: now,
    };
    parties.set(code, room);
    return { code, memberId: hostId, room: partySnapshot(room) };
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
    const memberId = generateToken();
    const name = cleanText(displayName, 32, 'Guest');
    const now = Date.now();
    room.members.set(memberId, { id: memberId, name, joinedAt: now });
    room.updatedAt = now;
    const snapshot = partySnapshot(room);
    broadcast(room.clients, 'members', { members: snapshot.members });
    return { code: room.code, memberId, room: snapshot };
  }

  function leaveParty(code, memberId) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room || !memberId) return false;
    room.members.delete(memberId);
    room.updatedAt = Date.now();
    if (room.members.size === 0 && room.clients.size === 0) {
      parties.delete(normalized);
      return true;
    }
    if (room.hostId === memberId && room.members.size > 0) {
      room.hostId = room.members.keys().next().value;
    }
    broadcast(room.clients, 'members', { members: partySnapshot(room).members, hostId: room.hostId });
    return true;
  }

  function updatePartyState(code, body) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room) return { status: 404, error: 'Watch party room not found.' };
    const actorId = typeof body?.memberId === 'string' ? body.memberId : '';
    if (!actorId || !room.members.has(actorId)) return { status: 403, error: 'Join the room before controlling playback.' };
    if (room.hostOnly && actorId !== room.hostId) return { status: 403, error: 'Only the host can control playback in this room.' };

    const now = Date.now();
    if (typeof body.hostOnly === 'boolean' && actorId === room.hostId) {
      room.hostOnly = body.hostOnly;
    }

    // Lightweight host browsing status update while browsing Afterframe before picking a video
    const isBrowsingOnly = typeof body.browsing === 'string'
      && body.mediaPath === undefined
      && body.currentTime === undefined
      && body.paused === undefined
      && body.playbackRate === undefined
      && body.hostOnly === undefined;
    if (isBrowsingOnly) {
      room.playback = {
        ...room.playback,
        browsing: cleanText(body.browsing, 120, ''),
        updatedAt: now,
      };
      room.updatedAt = now;
      broadcast(room.clients, 'browsing', { browsing: room.playback.browsing, actorId });
      return { status: 200, room: partySnapshot(room) };
    }

    const nextMediaPath = typeof body.mediaPath === 'string' && (body.mediaPath === '' || body.mediaPath.startsWith('/'))
      ? body.mediaPath.slice(0, 240)
      : room.playback.mediaPath;
    room.playback = {
      mediaPath: nextMediaPath,
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : room.playback.title,
      browsing: nextMediaPath ? '' : (typeof body.browsing === 'string' ? cleanText(body.browsing, 120, '') : room.playback.browsing),
      currentTime: Number.isFinite(body.currentTime) && body.currentTime >= 0 ? body.currentTime : room.playback.currentTime,
      paused: typeof body.paused === 'boolean' ? body.paused : room.playback.paused,
      playbackRate: Number.isFinite(body.playbackRate) && body.playbackRate > 0 && body.playbackRate <= 4 ? body.playbackRate : room.playback.playbackRate,
      actorId,
      updatedAt: now,
    };
    room.updatedAt = now;
    broadcast(room.clients, 'playback', {
      playback: room.playback,
      hostOnly: room.hostOnly,
      forceSync: Boolean(body.forceSync),
      heartbeat: Boolean(body.heartbeat),
    });
    return { status: 200, room: partySnapshot(room) };
  }

  function requestPartyResync(code, body) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room) return { status: 404, error: 'Watch party room not found.' };
    const memberId = typeof body?.memberId === 'string' ? body.memberId : '';
    if (!memberId || !room.members.has(memberId)) return { status: 403, error: 'Join the room to request a resync.' };
    const now = Date.now();
    room.updatedAt = now;
    broadcast(room.clients, 'resync-request', {
      requesterId: memberId,
      hostId: room.hostId,
      requestedAt: now,
    });
    return { status: 200, ok: true, room: partySnapshot(room) };
  }

  function postPartyChat(code, body) {
    const normalized = String(code || '').trim().toUpperCase();
    const room = CODE_PATTERN.test(normalized) ? parties.get(normalized) : null;
    if (!room) return { status: 404, error: 'Watch party room not found.' };
    const member = typeof body?.memberId === 'string' ? room.members.get(body.memberId) : null;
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

  function subscribeParty(code, request, response) {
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
    writeSse(response, 'snapshot', partySnapshot(room));
    const keepalive = setInterval(() => {
      if (!response.writableEnded) response.write(': ping\n\n');
    }, 25_000);
    keepalive.unref();
    request.once('close', () => {
      clearInterval(keepalive);
      room.clients.delete(response);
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
