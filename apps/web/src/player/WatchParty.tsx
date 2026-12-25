import { Dialog } from '@base-ui/react/dialog';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { navigate, post, request, RequestError, webHref } from '../catalog';
import { Icon } from '../components';
import { ModalToastHost, useToast } from '../Toast';

export interface PartyMember {
  id: string;
  name: string;
  isHost: boolean;
}

export interface PartyPlayback {
  mediaPath: string;
  title: string;
  browsing?: string;
  currentTime: number;
  paused: boolean;
  playbackRate: number;
  actorId: string;
  revision?: number;
  updatedAt: number;
}

export interface PartyMessage {
  id: string;
  memberId: string;
  name: string;
  text?: string;
  reaction?: string;
  at: number;
}

export interface PartyRoom {
  code: string;
  hostId: string;
  hostOnly: boolean;
  playback: PartyPlayback;
  members: PartyMember[];
  messages: PartyMessage[];
  updatedAt?: number;
  serverNow?: number;
}

export interface StoredPartySession {
  code: string;
  memberId: string;
  memberToken: string;
  name: string;
}

export interface PartyUserControlIntent {
  action: 'play' | 'pause' | 'seek' | 'rate';
  currentTime: number;
  paused: boolean;
  playbackRate: number;
}

export interface VideoStagePartyControl {
  active: boolean;
  isHost: boolean;
  hostOnly: boolean;
  canControl: boolean;
  hostName: string;
  roomPaused: boolean;
  onUserControl: (intent: PartyUserControlIntent) => void;
  onResyncRequest: () => void;
}

interface FloatingReaction {
  id: string;
  label: string;
}

interface LivePlaybackSnapshot {
  currentTime: number;
  paused: boolean;
  playbackRate: number;
  ready: boolean;
  buffering?: boolean;
  settlingRemote?: boolean;
}

const SESSION_KEY = 'afterframe.partySession';
export const partyQuickReactions = ['👏', '🔥', '😮', '😂', '❤️'] as const;
const quickReactions = partyQuickReactions;

export function effectivePlaybackTime(playback: PartyPlayback, now = Date.now()): number {
  const base = Number.isFinite(playback.currentTime) && playback.currentTime >= 0 ? playback.currentTime : 0;
  if (playback.paused) return base;
  const elapsedSec = Math.max(0, (now - playback.updatedAt) / 1000);
  const rate = Number.isFinite(playback.playbackRate) && playback.playbackRate > 0 ? playback.playbackRate : 1;
  return base + elapsedSec * rate;
}

function formatPartyTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatChatClock(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export async function copyPartyLinkText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea fallback on non-HTTPS LAN origins
  }
  try {
    if (typeof document === 'undefined') return false;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

export function readStoredPartySession(): StoredPartySession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPartySession>;
    if (
      typeof parsed.code === 'string'
      && parsed.code.length === 6
      && typeof parsed.memberId === 'string'
      && parsed.memberId.length > 0
      && typeof parsed.memberToken === 'string'
      && parsed.memberToken.length > 0
    ) {
      return {
        code: parsed.code,
        memberId: parsed.memberId,
        memberToken: parsed.memberToken,
        name: parsed.name || 'Viewer',
      };
    }
  } catch { /* ignore */ }
  return null;
}

export function writeStoredPartySession(session: StoredPartySession | null) {
  try {
    if (!session) sessionStorage.removeItem(SESSION_KEY);
    else sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch { /* ignore */ }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<StoredPartySession | null>('afterframe-party-session-change', { detail: session }));
  }
}

const readStoredSession = readStoredPartySession;
const writeStoredSession = writeStoredPartySession;

function queryLivePlayback(fallback: { currentTime: number; paused: boolean; playbackRate: number }): LivePlaybackSnapshot {
  const video = typeof document !== 'undefined' ? document.querySelector<HTMLVideoElement>('video') : null;
  const snapshot: LivePlaybackSnapshot = {
    currentTime: video && Number.isFinite(video.currentTime) ? video.currentTime : fallback.currentTime,
    paused: video ? video.paused : fallback.paused,
    playbackRate: video?.playbackRate || fallback.playbackRate || 1,
    ready: video ? video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0 : false,
    buffering: false,
    settlingRemote: false,
  };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('afterframe-query-playback', { detail: snapshot }));
  }
  return snapshot;
}

function memberDisplayName(room: PartyRoom | null, memberId: string, fallback = 'Party'): string {
  if (!room || !memberId) return fallback;
  return room.members.find(m => m.id === memberId)?.name || fallback;
}

export interface WatchPartyController {
  room: PartyRoom | null;
  memberId: string;
  isHost: boolean;
  canControl: boolean;
  connectionState: 'connected' | 'reconnecting';
  setupOpen: boolean;
  setSetupOpen: (open: boolean) => void;
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
  unreadCount: number;
  displayName: string;
  setDisplayName: (name: string) => void;
  joinCode: string;
  setJoinCode: (code: string) => void;
  chatText: string;
  setChatText: (text: string) => void;
  floatingReactions: FloatingReaction[];
  error: string;
  busy: boolean;
  syncStatus: string;
  serverNowMs: () => number;
  stageControl: VideoStagePartyControl;
  createRoom: () => Promise<void>;
  joinRoom: (event?: FormEvent, explicitCode?: string) => Promise<void>;
  resyncToRoom: () => Promise<void>;
  sendUserControl: (intent: PartyUserControlIntent) => void;
  toggleHostOnly: () => Promise<void>;
  sendChat: (event: FormEvent) => Promise<void>;
  sendReaction: (reaction: string) => Promise<void>;
  leaveRoom: () => Promise<void>;
  copyInviteLink: () => void;
}

export function useWatchParty({
  title,
  mediaPath,
  defaultName,
}: Readonly<{
  title: string;
  mediaPath: string;
  defaultName: string;
}>): WatchPartyController {
  const { notify } = useToast();
  const initialPartyCode = typeof window !== 'undefined'
    ? (new URLSearchParams(window.location.search).get('party') || '').trim().toUpperCase()
    : '';
  const [setupOpen, setSetupOpen] = useState(() => {
    if (!initialPartyCode) return false;
    const stored = readStoredSession();
    return !stored || stored.code !== initialPartyCode;
  });
  const [panelOpen, setPanelOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [displayName, setDisplayNameState] = useState(defaultName || 'Viewer');
  const displayNameEditedRef = useRef(false);
  const [joinCode, setJoinCode] = useState(initialPartyCode);
  const [room, setRoom] = useState<PartyRoom | null>(null);
  const [memberId, setMemberId] = useState('');
  const [memberToken, setMemberToken] = useState('');
  const [connectionState, setConnectionState] = useState<'connected' | 'reconnecting'>('connected');
  const [chatText, setChatText] = useState('');
  const [floatingReactions, setFloatingReactions] = useState<FloatingReaction[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncStatus, setSyncStatus] = useState('Auto-sync active');

  const memberIdRef = useRef('');
  memberIdRef.current = memberId;
  const memberTokenRef = useRef('');
  memberTokenRef.current = memberToken;
  const panelOpenRef = useRef(panelOpen);
  panelOpenRef.current = panelOpen;
  const roomRef = useRef<PartyRoom | null>(room);
  roomRef.current = room;
  const titleRef = useRef(title);
  titleRef.current = title;
  const mediaPathRef = useRef(mediaPath);
  mediaPathRef.current = mediaPath;
  const lastMediaPathRef = useRef(mediaPath);
  const navigatedByPartyPathRef = useRef('');
  const pushTimerRef = useRef<number | undefined>(undefined);
  const pendingInitialSyncRef = useRef(false);
  const resyncFallbackRef = useRef<number | undefined>(undefined);
  const clockOffsetRef = useRef(0);

  const setDisplayName = useCallback((name: string) => {
    displayNameEditedRef.current = true;
    setDisplayNameState(name);
  }, []);

  useEffect(() => {
    if (!displayNameEditedRef.current && defaultName && defaultName !== 'Viewer' && !roomRef.current) {
      setDisplayNameState(defaultName);
    }
  }, [defaultName]);

  const updateClockOffset = useCallback((serverNow?: number) => {
    if (typeof serverNow === 'number' && Number.isFinite(serverNow)) {
      clockOffsetRef.current = serverNow - Date.now();
    }
  }, []);

  const serverNowMs = useCallback(() => Date.now() + clockOffsetRef.current, []);

  const isHost = Boolean(room && memberId && room.hostId === memberId);
  const canControl = Boolean(room && memberId && (!room.hostOnly || isHost));

  const pushFloatingReaction = useCallback((label: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setFloatingReactions(prev => [...prev.slice(-3), { id, label }]);
    window.setTimeout(() => {
      setFloatingReactions(prev => prev.filter(item => item.id !== id));
    }, 2600);
  }, []);

  const applyRoomPlayback = useCallback((
    playback: PartyPlayback,
    code: string,
    options: { force?: boolean; forceSync?: boolean; heartbeat?: boolean } = {},
  ) => {
    const { force = false, forceSync = false, heartbeat = false } = options;
    if (!force && playback.actorId === memberIdRef.current) return;
    if (playback.mediaPath && playback.mediaPath !== window.location.pathname) {
      navigatedByPartyPathRef.current = playback.mediaPath;
      navigate(`${playback.mediaPath}?party=${code}`);
      return;
    }
    const targetTime = effectivePlaybackTime(playback, serverNowMs());
    window.dispatchEvent(new CustomEvent('afterframe-party-sync', {
      detail: {
        currentTime: targetTime,
        paused: playback.paused,
        playbackRate: playback.playbackRate,
        forceSync,
        heartbeat,
      },
    }));
  }, [serverNowMs]);

  // Reattach active party session on mount (or when URL ?party= points to a room)
  useEffect(() => {
    const stored = readStoredSession();
    if (!stored) {
      if (initialPartyCode) {
        setJoinCode(initialPartyCode);
        setSetupOpen(true);
      }
      return;
    }
    if (initialPartyCode && stored.code !== initialPartyCode) {
      setJoinCode(initialPartyCode);
      setSetupOpen(true);
      return;
    }
    let active = true;
    void request<{ room: PartyRoom }>(`/api/party/${stored.code}`).then(({ room: existing }) => {
      if (!active || !existing) return;
      const stillMember = existing.members.some(m => m.id === stored.memberId);
      if (!stillMember) {
        writeStoredSession(null);
        if (initialPartyCode) {
          setJoinCode(initialPartyCode);
          setSetupOpen(true);
        }
        return;
      }
      updateClockOffset(existing.serverNow);
      setMemberId(stored.memberId);
      setMemberToken(stored.memberToken);
      setDisplayNameState(stored.name);
      setRoom(existing);
      setSetupOpen(false);
      setPanelOpen(true);

      const currentPath = mediaPathRef.current;
      const allowed = !existing.hostOnly || existing.hostId === stored.memberId;
      const arrivedViaSync = Boolean(initialPartyCode);
      if (allowed && currentPath && currentPath !== '/' && existing.playback.mediaPath !== currentPath && !arrivedViaSync) {
        // Controller picked a movie/episode while browsing Afterframe -> bring everyone here
        const live = queryLivePlayback({ currentTime: 0, paused: true, playbackRate: 1 });
        void post<{ room: PartyRoom }>(`/api/party/${existing.code}/state`, {
          memberToken: stored.memberToken,
          mediaPath: currentPath,
          title: titleRef.current,
          currentTime: live.ready ? live.currentTime : 0,
          paused: live.ready ? live.paused : true,
          playbackRate: live.playbackRate,
          forceSync: true,
        }).then(res => {
          if (active) {
            updateClockOffset(res.room.serverNow);
            setRoom(res.room);
            setSyncStatus(live.ready && !live.paused ? 'Now playing for party' : 'Waiting for video to load…');
          }
        }).catch(() => {});
      } else if (existing.playback.mediaPath === currentPath) {
        pendingInitialSyncRef.current = true;
        if (existing.hostId !== stored.memberId) {
          // Ask the host's live player for its authoritative current timestamp
          void post(`/api/party/${existing.code}/resync`, { memberToken: stored.memberToken }).catch(() => {});
        }
      }
    }).catch(() => {
      if (active) {
        writeStoredSession(null);
        if (initialPartyCode) {
          setJoinCode(initialPartyCode);
          setSetupOpen(true);
        }
      }
    });
    return () => { active = false; };
  }, [initialPartyCode, updateClockOffset]);

  // Update the room's displayed title once PlayerPage finishes hydrating the episode/movie metadata
  useEffect(() => {
    const currentRoom = roomRef.current;
    if (!currentRoom || !memberToken || !title || title === 'Watch Party') return;
    const allowed = !currentRoom.hostOnly || currentRoom.hostId === memberIdRef.current;
    if (!allowed || currentRoom.playback.mediaPath !== mediaPath || currentRoom.playback.title === title) return;
    void post<{ room: PartyRoom }>(`/api/party/${currentRoom.code}/state`, {
      memberToken,
      title,
    }).then(res => {
      updateClockOffset(res.room.serverNow);
      setRoom(res.room);
    }).catch(() => {});
  }, [title, mediaPath, memberToken, updateClockOffset]);

  // Live SSE room subscription — stays connected across episode switches
  useEffect(() => {
    if (!room?.code || !memberToken || typeof EventSource === 'undefined') return;
    let active = true;
    const code = room.code;
    const source = new EventSource(`/api/party/${code}/events`);

    source.onopen = () => {
      if (!active) return;
      setConnectionState('connected');
      setError('');
    };

    source.onerror = () => {
      if (!active) return;
      setConnectionState('reconnecting');
      void request<{ room: PartyRoom }>(`/api/party/${code}`).then(({ room: fresh }) => {
        if (!active) return;
        if (!fresh || !fresh.members.some(m => m.id === memberIdRef.current)) {
          source.close();
          writeStoredSession(null);
          setRoom(null);
          setMemberId('');
          setMemberToken('');
          setPanelOpen(false);
          notify({ message: 'Watch Party room ended.', tone: 'default' });
        }
      }).catch(err => {
        if (!active) return;
        if (err instanceof RequestError && err.status === 404) {
          source.close();
          writeStoredSession(null);
          setRoom(null);
          setMemberId('');
          setMemberToken('');
          setPanelOpen(false);
          notify({ message: 'Watch Party ended because the server restarted.', tone: 'default' });
        }
        // Transient network hiccup — EventSource will keep trying to reconnect
      });
    };

    source.addEventListener('shutdown', () => {
      setConnectionState('reconnecting');
    });

    source.addEventListener('snapshot', event => {
      try {
        const next = JSON.parse((event as MessageEvent).data) as PartyRoom;
        updateClockOffset(next.serverNow);
        setConnectionState('connected');
        setRoom(next);
        if (pendingInitialSyncRef.current) {
          pendingInitialSyncRef.current = false;
          applyRoomPlayback(next.playback, next.code, { force: true, forceSync: true });
        }
      } catch { /* ignore */ }
    });

    source.addEventListener('settings', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as {
          hostOnly: boolean;
          title: string;
          actorId: string;
          serverNow?: number;
        };
        updateClockOffset(payload.serverNow);
        const prevHostOnly = roomRef.current?.hostOnly;
        setRoom(curr => curr ? {
          ...curr,
          hostOnly: payload.hostOnly,
          playback: { ...curr.playback, title: payload.title || curr.playback.title },
        } : curr);
        if (payload.actorId !== memberIdRef.current && prevHostOnly !== undefined && prevHostOnly !== payload.hostOnly) {
          notify({
            message: payload.hostOnly ? 'Host enabled Host-only controls.' : 'Everyone can control playback now.',
            tone: 'default',
          });
        }
      } catch { /* ignore */ }
    });

    source.addEventListener('playback', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as {
          playback: PartyPlayback;
          hostOnly: boolean;
          forceSync?: boolean;
          heartbeat?: boolean;
          serverNow?: number;
        };
        updateClockOffset(payload.serverNow);
        setRoom(curr => curr ? { ...curr, playback: payload.playback, hostOnly: payload.hostOnly } : curr);
        if (payload.playback.actorId !== memberIdRef.current) {
          window.clearTimeout(resyncFallbackRef.current);
          applyRoomPlayback(payload.playback, code, {
            force: Boolean(payload.forceSync),
            forceSync: Boolean(payload.forceSync),
            heartbeat: Boolean(payload.heartbeat),
          });
          if (!payload.heartbeat) {
            const actor = memberDisplayName(roomRef.current, payload.playback.actorId, 'Party');
            setSyncStatus(payload.playback.paused ? `Paused by ${actor}` : `Playing · ${actor}`);
          }
        }
      } catch { /* ignore */ }
    });

    source.addEventListener('resync-request', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { requesterId?: string; hostId?: string; serverNow?: number };
        updateClockOffset(payload.serverNow);
        const currentRoom = roomRef.current;
        if (!currentRoom || !memberIdRef.current || !memberTokenRef.current) return;
        // Host responds authoritatively with its REAL live playback position & play/pause state
        if (currentRoom.hostId === memberIdRef.current && payload.requesterId !== memberIdRef.current) {
          const live = queryLivePlayback({
            currentTime: currentRoom.playback.currentTime,
            paused: currentRoom.playback.paused,
            playbackRate: currentRoom.playback.playbackRate,
          });
          void post<{ room: PartyRoom }>(`/api/party/${currentRoom.code}/state`, {
            memberToken: memberTokenRef.current,
            mediaPath: mediaPathRef.current,
            title: titleRef.current,
            currentTime: live.ready ? live.currentTime : currentRoom.playback.currentTime,
            paused: live.ready ? live.paused : currentRoom.playback.paused,
            playbackRate: live.playbackRate,
            forceSync: true,
          }).then(res => {
            updateClockOffset(res.room.serverNow);
            setRoom(res.room);
          }).catch(() => {});
        }
      } catch { /* ignore */ }
    });

    source.addEventListener('members', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { members: PartyMember[]; hostId?: string; serverNow?: number };
        updateClockOffset(payload.serverNow);
        const prevHostId = roomRef.current?.hostId;
        setRoom(curr => curr ? { ...curr, members: payload.members, hostId: payload.hostId ?? curr.hostId } : curr);
        if (payload.hostId && payload.hostId === memberIdRef.current && prevHostId && prevHostId !== memberIdRef.current) {
          notify({ message: 'You are now the Watch Party host.', tone: 'success' });
        }
      } catch { /* ignore */ }
    });

    source.addEventListener('chat', event => {
      try {
        const msg = JSON.parse((event as MessageEvent).data) as PartyMessage;
        setRoom(curr => curr ? { ...curr, messages: [...curr.messages.slice(-59), msg] } : curr);
        if (!panelOpenRef.current && msg.memberId !== memberIdRef.current) {
          setUnreadCount(count => count + 1);
        }
      } catch { /* ignore */ }
    });

    source.addEventListener('reaction', event => {
      try {
        const msg = JSON.parse((event as MessageEvent).data) as PartyMessage;
        if (msg.reaction) pushFloatingReaction(`${msg.name} ${msg.reaction}`);
      } catch { /* ignore */ }
    });

    return () => {
      active = false;
      window.clearTimeout(resyncFallbackRef.current);
      source.close();
    };
  }, [room?.code, memberToken, applyRoomPlayback, pushFloatingReaction, updateClockOffset, notify]);

  // Host 6-second drift heartbeat (only while playing, never while paused or settling a remote command)
  useEffect(() => {
    if (!room?.code || !isHost || !memberToken) return;
    const code = room.code;
    const timer = window.setInterval(() => {
      const currentRoom = roomRef.current;
      if (!currentRoom || currentRoom.hostId !== memberIdRef.current) return;
      if (currentRoom.playback.paused) return;
      const live = queryLivePlayback({
        currentTime: currentRoom.playback.currentTime,
        paused: currentRoom.playback.paused,
        playbackRate: currentRoom.playback.playbackRate,
      });
      if (!live.ready || live.paused || live.buffering || live.settlingRemote) return;
      void post<{ room: PartyRoom }>(`/api/party/${code}/state`, {
        memberToken: memberTokenRef.current,
        currentTime: live.currentTime,
        playbackRate: live.playbackRate,
        heartbeat: true,
        baseRevision: currentRoom.playback.revision,
      }).then(res => {
        updateClockOffset(res.room.serverNow);
        setRoom(res.room);
      }).catch(() => {});
    }, 6000);
    return () => window.clearInterval(timer);
  }, [room?.code, isHost, memberToken, updateClockOffset]);

  // Clear unread count when opening panel
  useEffect(() => {
    if (panelOpen) setUnreadCount(0);
  }, [panelOpen]);

  // Cleanup debounce timer on unmount
  useEffect(() => () => {
    window.clearTimeout(pushTimerRef.current);
  }, []);

  // Direct intent-driven user playback control -> room sync
  const sendUserControl = useCallback((intent: PartyUserControlIntent) => {
    const currentRoom = roomRef.current;
    const token = memberTokenRef.current;
    if (!currentRoom || !token) return;
    const allowed = !currentRoom.hostOnly || currentRoom.hostId === memberIdRef.current;
    if (!allowed) return;

    const dispatchState = () => {
      const latestRoom = roomRef.current;
      if (!latestRoom || !memberTokenRef.current) return;
      void post<{ room: PartyRoom }>(`/api/party/${latestRoom.code}/state`, {
        memberToken: memberTokenRef.current,
        mediaPath: mediaPathRef.current,
        title: titleRef.current,
        currentTime: intent.currentTime,
        paused: intent.paused,
        playbackRate: intent.playbackRate,
      }).then(res => {
        updateClockOffset(res.room.serverNow);
        setRoom(res.room);
        setError('');
        setSyncStatus(intent.paused ? 'Auto-sync · Paused' : 'Auto-sync · Playing');
      }).catch(err => {
        const msg = err instanceof Error ? err.message : 'Could not sync playback.';
        setError(msg);
      });
    };

    window.clearTimeout(pushTimerRef.current);
    // Play and pause go immediately with zero debounce so toggles never race or drop
    if (intent.action === 'play' || intent.action === 'pause') {
      dispatchState();
    } else {
      pushTimerRef.current = window.setTimeout(dispatchState, 120);
    }
  }, [updateClockOffset]);

  // Automatically follow episode/media change when controller switches episodes,
  // or resync when a guest follows the room to a new episode in the same series.
  useEffect(() => {
    if (lastMediaPathRef.current === mediaPath) return;
    lastMediaPathRef.current = mediaPath;
    if (navigatedByPartyPathRef.current === mediaPath) {
      navigatedByPartyPathRef.current = '';
      const currentRoom = roomRef.current;
      if (currentRoom && memberTokenRef.current) {
        void post(`/api/party/${currentRoom.code}/resync`, { memberToken: memberTokenRef.current }).catch(() => {});
      }
      return;
    }
    const currentRoom = roomRef.current;
    if (!currentRoom || !memberTokenRef.current) return;
    const allowed = !currentRoom.hostOnly || currentRoom.hostId === memberIdRef.current;
    if (!allowed || currentRoom.playback.mediaPath === mediaPath) return;
    void post<{ room: PartyRoom }>(`/api/party/${currentRoom.code}/state`, {
      memberToken: memberTokenRef.current,
      mediaPath,
      title: titleRef.current,
      currentTime: 0,
      paused: true,
      playbackRate: 1,
      forceSync: true,
    }).then(res => {
      updateClockOffset(res.room.serverNow);
      setRoom(res.room);
      setSyncStatus('Synced new episode');
    }).catch(err => {
      setError(err instanceof Error ? err.message : 'Could not switch episode for party.');
    });
  }, [mediaPath, updateClockOffset]);

  const leavePreviousSessionIfDifferent = useCallback((nextCode?: string) => {
    const previous = readStoredSession();
    if (previous && previous.code !== nextCode) {
      void post(`/api/party/${previous.code}/leave`, { memberToken: previous.memberToken }).catch(() => {});
    }
  }, []);

  async function createRoom() {
    setBusy(true);
    setError('');
    try {
      const live = queryLivePlayback({ currentTime: 0, paused: true, playbackRate: 1 });
      const cleanName = displayName.trim() || 'Host';
      const res = await post<{ code: string; memberId: string; memberToken: string; room: PartyRoom }>('/api/party', {
        hostName: cleanName,
        mediaPath: mediaPathRef.current,
        title: titleRef.current,
        currentTime: live.currentTime,
        paused: live.paused,
        playbackRate: live.playbackRate,
      });
      leavePreviousSessionIfDifferent(res.code);
      updateClockOffset(res.room.serverNow);
      setMemberId(res.memberId);
      setMemberToken(res.memberToken);
      setRoom(res.room);
      setSetupOpen(false);
      setPanelOpen(true);
      setSyncStatus('Auto-sync active');
      writeStoredSession({ code: res.code, memberId: res.memberId, memberToken: res.memberToken, name: cleanName });
      notify({ message: `Watch Party ${res.code} is live. Play, pause, or seek syncs automatically.`, tone: 'success' });
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not create room.');
    } finally {
      setBusy(false);
    }
  }

  async function joinRoom(event?: FormEvent, explicitCode?: string) {
    event?.preventDefault();
    const code = (explicitCode ?? joinCode).trim().toUpperCase();
    if (code.length !== 6) {
      setError('Enter a 6-character room code.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const cleanName = displayName.trim() || 'Guest';
      const res = await post<{ code: string; memberId: string; memberToken: string; room: PartyRoom }>(`/api/party/${code}/join`, {
        name: cleanName,
      });
      leavePreviousSessionIfDifferent(res.code);
      updateClockOffset(res.room.serverNow);
      setMemberId(res.memberId);
      setMemberToken(res.memberToken);
      setRoom(res.room);
      setSetupOpen(false);
      setPanelOpen(true);
      setSyncStatus('Syncing to host…');
      writeStoredSession({ code: res.code, memberId: res.memberId, memberToken: res.memberToken, name: cleanName });
      const switchingMedia = Boolean(res.room.playback.mediaPath && res.room.playback.mediaPath !== window.location.pathname);
      if (switchingMedia) {
        // Navigating to the room's mediaPath will remount/reattach and request resync on arrival
        applyRoomPlayback(res.room.playback, res.code, { force: true, forceSync: true });
      } else {
        pendingInitialSyncRef.current = false;
        applyRoomPlayback(res.room.playback, res.code, { force: true, forceSync: true });
        void post(`/api/party/${res.code}/resync`, { memberToken: res.memberToken }).catch(() => {});
      }
      notify({ message: `Joined Watch Party ${res.code}. Syncing to host…`, tone: 'success' });
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Room not found.');
    } finally {
      setBusy(false);
    }
  }

  const resyncToRoom = useCallback(async () => {
    const currentRoom = roomRef.current;
    const token = memberTokenRef.current;
    if (!currentRoom || !memberIdRef.current || !token) return;
    if (currentRoom.hostId === memberIdRef.current) {
      // Host pushes its authoritative live playback state to pull everyone to the host's exact timestamp
      const live = queryLivePlayback({
        currentTime: currentRoom.playback.currentTime,
        paused: currentRoom.playback.paused,
        playbackRate: currentRoom.playback.playbackRate,
      });
      try {
        const res = await post<{ room: PartyRoom }>(`/api/party/${currentRoom.code}/state`, {
          memberToken: token,
          mediaPath: mediaPathRef.current,
          title: titleRef.current,
          currentTime: live.ready ? live.currentTime : currentRoom.playback.currentTime,
          paused: live.ready ? live.paused : currentRoom.playback.paused,
          playbackRate: live.playbackRate,
          forceSync: true,
        });
        updateClockOffset(res.room.serverNow);
        setRoom(res.room);
        setError('');
        setSyncStatus('Synced everyone to you');
        notify({ message: `Synced room to your playback (${formatPartyTime(res.room.playback.currentTime)}).`, tone: 'success' });
      } catch (error_) {
        setError(error_ instanceof Error ? error_.message : 'Could not sync room.');
      }
      return;
    }

    // Guest requests a fresh authoritative timestamp directly from the host's live player
    setSyncStatus('Syncing to host…');
    try {
      await post(`/api/party/${currentRoom.code}/resync`, { memberToken: token });
      window.clearTimeout(resyncFallbackRef.current);
      resyncFallbackRef.current = window.setTimeout(() => {
        void request<{ room: PartyRoom }>(`/api/party/${currentRoom.code}`).then(({ room: fresh }) => {
          if (!fresh) return;
          updateClockOffset(fresh.serverNow);
          setRoom(fresh);
          applyRoomPlayback(fresh.playback, fresh.code, { force: true, forceSync: true });
          setSyncStatus('Synced to host');
          notify({ message: `Resynced to host (${formatPartyTime(effectivePlaybackTime(fresh.playback, serverNowMs()))}).`, tone: 'default' });
        }).catch(() => {});
      }, 1500);
    } catch {
      applyRoomPlayback(currentRoom.playback, currentRoom.code, { force: true, forceSync: true });
      setSyncStatus('Synced to host');
    }
  }, [applyRoomPlayback, notify, serverNowMs, updateClockOffset]);

  async function toggleHostOnly() {
    if (!room || !isHost || !memberToken) return;
    try {
      const res = await post<{ room: PartyRoom }>(`/api/party/${room.code}/state`, {
        memberToken,
        hostOnly: !room.hostOnly,
      });
      updateClockOffset(res.room.serverNow);
      setRoom(res.room);
      setError('');
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not update control mode.');
    }
  }

  async function sendChat(event: FormEvent) {
    event.preventDefault();
    if (!room || !memberToken || !chatText.trim()) return;
    const text = chatText.trim();
    setChatText('');
    try {
      await post(`/api/party/${room.code}/chat`, { memberToken, text });
      setError('');
    } catch (error_) {
      setChatText(text);
      setError(error_ instanceof Error ? error_.message : 'Could not send message.');
    }
  }

  async function sendReaction(reaction: string) {
    if (!room || !memberToken) return;
    try {
      await post(`/api/party/${room.code}/chat`, { memberToken, reaction });
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not send reaction.');
    }
  }

  async function leaveRoom() {
    if (room && memberToken) {
      await post(`/api/party/${room.code}/leave`, { memberToken }).catch(() => {});
    }
    writeStoredSession(null);
    setRoom(null);
    setMemberId('');
    setMemberToken('');
    setPanelOpen(false);
    setUnreadCount(0);
    setError('');
  }

  function copyInviteLink() {
    if (!room) return;
    const url = `${window.location.origin}${webHref(`party/${room.code}`)}`;
    void copyPartyLinkText(url).then(ok => {
      if (ok) notify({ message: `Copied invite link for room ${room.code}.`, tone: 'success' });
      else notify({ message: `Copy failed — share room code ${room.code} manually.`, tone: 'error' });
    });
  }

  const hostName = useMemo(
    () => room?.members.find(m => m.isHost)?.name || 'Host',
    [room],
  );

  const stageControl: VideoStagePartyControl = useMemo(() => ({
    active: Boolean(room),
    isHost,
    hostOnly: Boolean(room?.hostOnly),
    canControl: !room || canControl,
    hostName,
    roomPaused: room?.playback.paused ?? true,
    onUserControl: sendUserControl,
    onResyncRequest: () => { void resyncToRoom(); },
  }), [room, isHost, canControl, hostName, sendUserControl, resyncToRoom]);

  return {
    room,
    memberId,
    isHost,
    canControl,
    connectionState,
    setupOpen,
    setSetupOpen,
    panelOpen,
    setPanelOpen,
    unreadCount,
    displayName,
    setDisplayName,
    joinCode,
    setJoinCode,
    chatText,
    setChatText,
    floatingReactions,
    error,
    busy,
    syncStatus,
    serverNowMs,
    stageControl,
    createRoom,
    joinRoom,
    resyncToRoom,
    sendUserControl,
    toggleHostOnly,
    sendChat,
    sendReaction,
    leaveRoom,
    copyInviteLink,
  };
}

export function WatchPartyTrigger({ party, externalTrigger }: Readonly<{
  party: WatchPartyController;
  externalTrigger?: RefObject<HTMLButtonElement | null>;
}>) {
  const closeRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      {party.floatingReactions.length > 0 && (
        <div className="af-party-reaction-stack" aria-live="polite">
          {party.floatingReactions.map(item => (
            <div key={item.id} className="af-party-reaction-toast">{item.label}</div>
          ))}
        </div>
      )}

      {party.room ? !externalTrigger && (
        <button
          type="button"
          className="af-button af-secondary af-control-compact af-topbar-btn is-active"
          title={party.panelOpen ? 'Hide Watch Party' : 'Show Watch Party'}
          aria-pressed={party.panelOpen}
          onClick={() => party.setPanelOpen(!party.panelOpen)}
        >
          <Icon name="user" size="sm" />
          <span>{`Party · ${party.room.code} (${party.room.members.length})`}</span>
          {party.unreadCount > 0 && !party.panelOpen && (
            <span className="af-party-unread-badge" aria-label={`${party.unreadCount} unread messages`}>
              {party.unreadCount}
            </span>
          )}
        </button>
      ) : (
        <Dialog.Root open={party.setupOpen} onOpenChange={party.setSetupOpen}>
          {!externalTrigger && <Dialog.Trigger className="af-button af-secondary af-control-compact af-topbar-btn" title="Watch Party">
            <Icon name="user" size="sm" />
            <span>Watch Party</span>
          </Dialog.Trigger>}
          <Dialog.Portal>
            <Dialog.Backdrop className="af-scrim" />
            <Dialog.Popup className="af-modal af-modal-structured af-party-modal" initialFocus={closeRef} finalFocus={externalTrigger}>
              <header className="af-settings-header">
                <div>
                  <Dialog.Title>Watch Party</Dialog.Title>
                  <p className="af-meta">
                    Play, pause, seek, and episode changes sync automatically beside the video.
                  </p>
                </div>
                <Dialog.Close ref={closeRef} className="af-icon-button" aria-label="Close Watch Party">
                  <Icon name="close" />
                </Dialog.Close>
              </header>

              <div className="af-pick-body">
                <div className="af-party-setup">
                  <label className="af-pick-field">
                    <span>Your display name</span>
                    <input
                      className="af-input"
                      maxLength={32}
                      value={party.displayName}
                      onChange={e => party.setDisplayName(e.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="af-button af-primary"
                    disabled={party.busy}
                    onClick={() => void party.createRoom()}
                  >
                    Start a new Watch Party
                  </button>
                  <hr className="af-party-divider" />
                  <form className="af-party-join-form" onSubmit={e => void party.joinRoom(e)}>
                    <label className="af-pick-field">
                      <span>Join with 6-character code</span>
                      <input
                        className="af-input af-party-code-input"
                        maxLength={6}
                        placeholder="ABCDEF"
                        value={party.joinCode}
                        onChange={e => party.setJoinCode(e.target.value.toUpperCase())}
                      />
                    </label>
                    <button type="submit" className="af-button af-secondary" disabled={party.busy}>
                      Join room
                    </button>
                  </form>
                  {party.error && <p className="af-meta" role="alert">{party.error}</p>}
                </div>
              </div>
              <ModalToastHost />
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}

function PartyLiveTime({ playback, serverNowMs }: Readonly<{ playback: PartyPlayback; serverNowMs: () => number }>) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (playback.paused) return;
    const timer = window.setInterval(() => setTick(t => t + 1), 1000);
    return () => window.clearInterval(timer);
  }, [playback.paused]);
  return <>{formatPartyTime(effectivePlaybackTime(playback, serverNowMs()))}</>;
}

export function WatchPartyPanel({ party }: Readonly<{ party: WatchPartyController }>) {
  const logRef = useRef<HTMLDivElement>(null);
  const chatMessages = party.room ? party.room.messages.filter(m => Boolean(m.text)) : [];

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatMessages.length]);

  if (!party.room || !party.panelOpen) return null;

  return (
    <aside className="af-party-panel" aria-label={`Watch Party ${party.room.code}`}>
      <header className="af-party-panel-header">
        <div className="af-party-panel-heading">
          <div className="af-party-title-row">
            <h2>{`Party · ${party.room.code}`}</h2>
            <span className={`af-party-live-dot ${party.room.playback.paused || party.connectionState === 'reconnecting' ? 'is-paused' : ''}`} aria-hidden="true" />
          </div>
          <p className="af-meta af-party-sync-line">
            {party.connectionState === 'reconnecting'
              ? 'Reconnecting to Watch Party…'
              : <>{party.syncStatus} · <PartyLiveTime playback={party.room.playback} serverNowMs={party.serverNowMs} /> · {party.room.members.length} watching</>}
          </p>
        </div>
        <button
          type="button"
          className="af-icon-button"
          aria-label="Hide Watch Party panel"
          onClick={() => party.setPanelOpen(false)}
        >
          <Icon name="close" size="sm" />
        </button>
      </header>

      <div className="af-party-panel-actions">
        <button type="button" className="af-button af-secondary af-control-compact" onClick={() => void party.resyncToRoom()}>
          {party.isHost ? 'Sync everyone' : 'Resync to host'}
        </button>
        <button type="button" className="af-button af-secondary af-control-compact" onClick={party.copyInviteLink}>
          Copy link
        </button>
        <a className="af-button af-secondary af-control-compact" href={webHref(`party/${party.room.code}`)}>
          Lobby
        </a>
        {party.isHost ? (
          <button
            type="button"
            className="af-button af-secondary af-control-compact"
            aria-pressed={party.room.hostOnly}
            onClick={() => void party.toggleHostOnly()}
          >
            {party.room.hostOnly ? 'Host-only' : 'All control'}
          </button>
        ) : party.room.hostOnly && (
          <span className="af-party-member-chip is-host">Host-only controls</span>
        )}
        <button type="button" className="af-button af-secondary af-control-compact af-danger-link" onClick={() => void party.leaveRoom()}>
          Leave
        </button>
      </div>

      <div className="af-party-members" aria-label="Viewers in room">
        {party.room.members.map(member => (
          <span key={member.id} className={`af-party-member-chip ${member.isHost ? 'is-host' : ''}`}>
            {member.name}{member.isHost ? ' · Host' : ''}
          </span>
        ))}
      </div>

      <div className="af-party-chat-log af-party-panel-log" ref={logRef} aria-live="polite">
        {chatMessages.length === 0 ? (
          <p className="af-meta af-party-empty">
            {party.canControl
              ? 'Play, pause, or scrub the video — everyone stays in sync automatically.'
              : 'Synced to the host’s playback. Send a message or reaction below.'}
          </p>
        ) : (
          chatMessages.map(msg => (
            <p key={msg.id} className="af-party-chat-line">
              <span className="af-party-chat-time">{formatChatClock(msg.at)}</span>
              <strong>{msg.name}:</strong> {msg.text}
            </p>
          ))
        )}
      </div>

      <div className="af-party-panel-footer">
        <div className="af-party-reactions" role="group" aria-label="Quick reactions">
          {quickReactions.map(emoji => (
            <button key={emoji} type="button" className="af-pacing-pill" onClick={() => void party.sendReaction(emoji)}>
              {emoji}
            </button>
          ))}
        </div>

        <form className="af-party-chat-form" onSubmit={e => void party.sendChat(e)}>
          <input
            className="af-input"
            maxLength={280}
            placeholder="Message the party…"
            value={party.chatText}
            onChange={e => party.setChatText(e.target.value)}
          />
          <button type="submit" className="af-button af-primary af-control-compact">Send</button>
        </form>
        {party.error && <p className="af-meta" role="alert">{party.error}</p>}
      </div>
    </aside>
  );
}

/** Standalone trigger + panel wrapper (used in tests and compact embeds). */
export function WatchPartyButton({
  title,
  mediaPath,
  defaultName,
}: Readonly<{
  title: string;
  mediaPath: string;
  defaultName: string;
}>) {
  const party = useWatchParty({ title, mediaPath, defaultName });
  return (
    <>
      <WatchPartyTrigger party={party} />
      <WatchPartyPanel party={party} />
    </>
  );
}
