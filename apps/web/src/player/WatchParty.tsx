import { Dialog } from '@base-ui/react/dialog';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { navigate, post, request, webHref } from '../catalog';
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
}

export interface StoredPartySession {
  code: string;
  memberId: string;
  name: string;
}

interface FloatingReaction {
  id: string;
  label: string;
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

export function readStoredPartySession(): StoredPartySession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPartySession>;
    if (typeof parsed.code === 'string' && typeof parsed.memberId === 'string' && parsed.code.length === 6) {
      return { code: parsed.code, memberId: parsed.memberId, name: parsed.name || 'Viewer' };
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

function queryLivePlayback(fallback: { currentTime: number; paused: boolean; playbackRate: number }) {
  const video = typeof document !== 'undefined' ? document.querySelector<HTMLVideoElement>('video') : null;
  const snapshot = {
    currentTime: video && Number.isFinite(video.currentTime) ? video.currentTime : fallback.currentTime,
    paused: video ? video.paused : fallback.paused,
    playbackRate: video?.playbackRate || fallback.playbackRate || 1,
    ready: video ? video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0 : false,
  };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('afterframe-query-playback', { detail: snapshot }));
  }
  return snapshot;
}

export interface WatchPartyController {
  room: PartyRoom | null;
  memberId: string;
  isHost: boolean;
  canControl: boolean;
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
  liveTimeLabel: string;
  createRoom: () => Promise<void>;
  joinRoom: (event?: FormEvent, explicitCode?: string) => Promise<void>;
  resyncToRoom: () => Promise<void>;
  pushManualSync: (paused: boolean) => Promise<void>;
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
  const [setupOpen, setSetupOpen] = useState(Boolean(initialPartyCode));
  const [panelOpen, setPanelOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [displayName, setDisplayName] = useState(defaultName || 'Viewer');
  const [joinCode, setJoinCode] = useState(initialPartyCode);
  const [room, setRoom] = useState<PartyRoom | null>(null);
  const [memberId, setMemberId] = useState('');
  const [chatText, setChatText] = useState('');
  const [floatingReactions, setFloatingReactions] = useState<FloatingReaction[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncStatus, setSyncStatus] = useState('Auto-sync active');
  const [tick, setTick] = useState(0);

  const memberIdRef = useRef('');
  memberIdRef.current = memberId;
  const panelOpenRef = useRef(panelOpen);
  panelOpenRef.current = panelOpen;
  const roomRef = useRef<PartyRoom | null>(room);
  roomRef.current = room;
  const titleRef = useRef(title);
  titleRef.current = title;
  const lastMediaPathRef = useRef(mediaPath);
  const pushTimerRef = useRef<number | undefined>(undefined);
  const pendingInitialSyncRef = useRef(false);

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
      navigate(`${playback.mediaPath}?party=${code}`);
      return;
    }
    const targetTime = effectivePlaybackTime(playback);
    window.dispatchEvent(new CustomEvent('afterframe-party-sync', {
      detail: {
        currentTime: targetTime,
        paused: playback.paused,
        playbackRate: playback.playbackRate,
        forceSync,
        heartbeat,
      },
    }));
  }, []);

  // Reattach active party session across navigations (e.g., from Lobby -> Player or Ep 1 -> Ep 2)
  useEffect(() => {
    const stored = readStoredSession();
    if (!stored) return;
    let active = true;
    void request<{ room: PartyRoom }>(`/api/party/${stored.code}`).then(({ room: existing }) => {
      if (!active || !existing) return;
      const stillMember = existing.members.some(m => m.id === stored.memberId);
      if (!stillMember) {
        writeStoredSession(null);
        return;
      }
      setMemberId(stored.memberId);
      setDisplayName(stored.name);
      setRoom(existing);
      setSetupOpen(false);
      setPanelOpen(true);

      const allowed = !existing.hostOnly || existing.hostId === stored.memberId;
      const arrivedViaSync = Boolean(initialPartyCode);
      if (allowed && mediaPath && mediaPath !== '/' && existing.playback.mediaPath !== mediaPath && !arrivedViaSync) {
        // Host picked a movie/episode while browsing Afterframe -> bring everyone here, starting paused until player actually loads!
        const live = queryLivePlayback({ currentTime: 0, paused: true, playbackRate: 1 });
        void post<{ room: PartyRoom }>(`/api/party/${existing.code}/state`, {
          memberId: stored.memberId,
          mediaPath,
          title: titleRef.current,
          currentTime: live.ready ? live.currentTime : 0,
          paused: live.ready ? live.paused : true,
          playbackRate: live.playbackRate,
          forceSync: true,
        }).then(res => {
          if (active) {
            setRoom(res.room);
            setSyncStatus(live.ready && !live.paused ? 'Now playing for party' : 'Waiting for video to load…');
          }
        }).catch(() => {});
      } else if (existing.playback.mediaPath === mediaPath) {
        pendingInitialSyncRef.current = true;
        if (existing.hostId !== stored.memberId) {
          // Ask the host's live player for its authoritative current timestamp
          void post(`/api/party/${existing.code}/resync`, { memberId: stored.memberId }).catch(() => {});
        }
      }
    }).catch(() => {
      if (active) writeStoredSession(null);
    });
    return () => { active = false; };
  }, [mediaPath, initialPartyCode]);

  // Update the room's displayed title once PlayerPage finishes hydrating the episode/movie metadata
  useEffect(() => {
    const currentRoom = roomRef.current;
    if (!currentRoom || !memberId || !title || title === 'Watch Party') return;
    const allowed = !currentRoom.hostOnly || currentRoom.hostId === memberId;
    if (!allowed || currentRoom.playback.mediaPath !== mediaPath || currentRoom.playback.title === title) return;
    void post<{ room: PartyRoom }>(`/api/party/${currentRoom.code}/state`, {
      memberId,
      title,
    }).then(res => setRoom(res.room)).catch(() => {});
  }, [title, mediaPath, memberId]);

  const resyncFallbackRef = useRef<number | undefined>(undefined);

  // Live SSE room subscription
  useEffect(() => {
    if (!room?.code || typeof EventSource === 'undefined') return;
    const code = room.code;
    const source = new EventSource(`/api/party/${code}/events`);

    source.addEventListener('snapshot', event => {
      try {
        const next = JSON.parse((event as MessageEvent).data) as PartyRoom;
        setRoom(next);
        if (pendingInitialSyncRef.current) {
          pendingInitialSyncRef.current = false;
          applyRoomPlayback(next.playback, next.code, { force: true, forceSync: true });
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
        };
        setRoom(curr => curr ? { ...curr, playback: payload.playback, hostOnly: payload.hostOnly } : curr);
        if (payload.playback.actorId !== memberIdRef.current) {
          window.clearTimeout(resyncFallbackRef.current);
          applyRoomPlayback(payload.playback, code, {
            force: Boolean(payload.forceSync),
            forceSync: Boolean(payload.forceSync),
            heartbeat: Boolean(payload.heartbeat),
          });
          if (!payload.heartbeat) {
            setSyncStatus(payload.playback.paused ? 'Paused by party' : 'Synced to host');
          }
        }
      } catch { /* ignore */ }
    });
    source.addEventListener('resync-request', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { requesterId?: string; hostId?: string };
        const currentRoom = roomRef.current;
        if (!currentRoom || !memberIdRef.current) return;
        // Host responds authoritatively with its REAL live playback position & play/pause state
        if (currentRoom.hostId === memberIdRef.current && payload.requesterId !== memberIdRef.current) {
          const live = queryLivePlayback({
            currentTime: currentRoom.playback.currentTime,
            paused: currentRoom.playback.paused,
            playbackRate: currentRoom.playback.playbackRate,
          });
          void post<{ room: PartyRoom }>(`/api/party/${currentRoom.code}/state`, {
            memberId: memberIdRef.current,
            mediaPath,
            title: titleRef.current,
            currentTime: live.ready ? live.currentTime : currentRoom.playback.currentTime,
            paused: live.ready ? live.paused : currentRoom.playback.paused,
            playbackRate: live.playbackRate,
            forceSync: true,
          }).then(res => setRoom(res.room)).catch(() => {});
        }
      } catch { /* ignore */ }
    });
    source.addEventListener('members', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { members: PartyMember[]; hostId?: string };
        setRoom(curr => curr ? { ...curr, members: payload.members, hostId: payload.hostId ?? curr.hostId } : curr);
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
      window.clearTimeout(resyncFallbackRef.current);
      source.close();
    };
  }, [room?.code, mediaPath, applyRoomPlayback, pushFloatingReaction]);

  // Host 6-second authoritative heartbeat so server clock & guests never drift from the host
  useEffect(() => {
    if (!room?.code || !isHost || !memberId) return;
    const code = room.code;
    const timer = window.setInterval(() => {
      const currentRoom = roomRef.current;
      if (!currentRoom || currentRoom.hostId !== memberIdRef.current) return;
      const live = queryLivePlayback({
        currentTime: currentRoom.playback.currentTime,
        paused: currentRoom.playback.paused,
        playbackRate: currentRoom.playback.playbackRate,
      });
      if (!live.ready) return;
      void post<{ room: PartyRoom }>(`/api/party/${code}/state`, {
        memberId: memberIdRef.current,
        currentTime: live.currentTime,
        paused: live.paused,
        playbackRate: live.playbackRate,
        heartbeat: true,
      }).then(res => setRoom(res.room)).catch(() => {});
    }, 6000);
    return () => window.clearInterval(timer);
  }, [room?.code, isHost, memberId]);

  // Clear unread count when opening panel
  useEffect(() => {
    if (panelOpen) setUnreadCount(0);
  }, [panelOpen]);

  // Update displayed room clock every second while playing
  useEffect(() => {
    if (!room || room.playback.paused) return;
    const timer = window.setInterval(() => setTick(t => t + 1), 1000);
    return () => window.clearInterval(timer);
  }, [room]);

  // Automatic local play/pause/seek/rate -> room sync
  useEffect(() => {
    if (!room?.code || !memberId) return;
    const onLocalPlayback = (event: Event) => {
      const currentRoom = roomRef.current;
      if (!currentRoom) return;
      const allowed = !currentRoom.hostOnly || currentRoom.hostId === memberIdRef.current;
      if (!allowed) return;
      const detail = (event as CustomEvent<{ currentTime: number; paused: boolean; playbackRate: number; ready?: boolean }>).detail;
      if (!detail || detail.ready === false) return;
      clearTimeout(pushTimerRef.current);
      pushTimerRef.current = window.setTimeout(() => {
        void post<{ room: PartyRoom }>(`/api/party/${currentRoom.code}/state`, {
          memberId: memberIdRef.current,
          mediaPath,
          title,
          currentTime: detail.currentTime,
          paused: detail.paused,
          playbackRate: detail.playbackRate,
        }).then(res => {
          setRoom(res.room);
          setSyncStatus(detail.paused ? 'Auto-sync · Paused' : 'Auto-sync · Playing');
        }).catch(() => {});
      }, 160);
    };
    window.addEventListener('afterframe-local-playback', onLocalPlayback);
    return () => {
      clearTimeout(pushTimerRef.current);
      window.removeEventListener('afterframe-local-playback', onLocalPlayback);
    };
  }, [room?.code, memberId, mediaPath, title]);

  // Automatically follow episode/media change when host or controller switches episodes
  useEffect(() => {
    if (lastMediaPathRef.current === mediaPath) return;
    lastMediaPathRef.current = mediaPath;
    const currentRoom = roomRef.current;
    if (!currentRoom || !memberIdRef.current) return;
    const allowed = !currentRoom.hostOnly || currentRoom.hostId === memberIdRef.current;
    if (!allowed || currentRoom.playback.mediaPath === mediaPath) return;
    void post<{ room: PartyRoom }>(`/api/party/${currentRoom.code}/state`, {
      memberId: memberIdRef.current,
      mediaPath,
      title,
      currentTime: 0,
      paused: true,
      playbackRate: 1,
      forceSync: true,
    }).then(res => {
      setRoom(res.room);
      setSyncStatus('Synced new episode');
    }).catch(() => {});
  }, [mediaPath, title]);

  async function createRoom() {
    setBusy(true);
    setError('');
    try {
      const live = queryLivePlayback({ currentTime: 0, paused: true, playbackRate: 1 });
      const cleanName = displayName.trim() || 'Host';
      const res = await post<{ code: string; memberId: string; room: PartyRoom }>('/api/party', {
        hostName: cleanName,
        mediaPath,
        title,
        currentTime: live.currentTime,
        paused: live.paused,
        playbackRate: live.playbackRate,
      });
      setMemberId(res.memberId);
      setRoom(res.room);
      setSetupOpen(false);
      setPanelOpen(true);
      setSyncStatus('Auto-sync active');
      writeStoredSession({ code: res.code, memberId: res.memberId, name: cleanName });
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
      const res = await post<{ code: string; memberId: string; room: PartyRoom }>(`/api/party/${code}/join`, {
        name: cleanName,
      });
      setMemberId(res.memberId);
      setRoom(res.room);
      setSetupOpen(false);
      setPanelOpen(true);
      setSyncStatus('Syncing to host…');
      pendingInitialSyncRef.current = true;
      writeStoredSession({ code: res.code, memberId: res.memberId, name: cleanName });
      applyRoomPlayback(res.room.playback, res.code, { force: true, forceSync: true });
      void post(`/api/party/${res.code}/resync`, { memberId: res.memberId }).catch(() => {});
      notify({ message: `Joined Watch Party ${res.code}. Syncing to host…`, tone: 'success' });
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Room not found.');
    } finally {
      setBusy(false);
    }
  }

  async function resyncToRoom() {
    if (!room || !memberId) return;
    if (isHost) {
      // Host pushes its authoritative live playback state to pull everyone to the host's exact timestamp
      const live = queryLivePlayback({
        currentTime: room.playback.currentTime,
        paused: room.playback.paused,
        playbackRate: room.playback.playbackRate,
      });
      try {
        const res = await post<{ room: PartyRoom }>(`/api/party/${room.code}/state`, {
          memberId,
          mediaPath,
          title: titleRef.current,
          currentTime: live.ready ? live.currentTime : room.playback.currentTime,
          paused: live.ready ? live.paused : room.playback.paused,
          playbackRate: live.playbackRate,
          forceSync: true,
        });
        setRoom(res.room);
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
      await post(`/api/party/${room.code}/resync`, { memberId });
      window.clearTimeout(resyncFallbackRef.current);
      resyncFallbackRef.current = window.setTimeout(() => {
        void request<{ room: PartyRoom }>(`/api/party/${room.code}`).then(({ room: fresh }) => {
          if (!fresh) return;
          setRoom(fresh);
          applyRoomPlayback(fresh.playback, fresh.code, { force: true, forceSync: true });
          setSyncStatus('Synced to host');
          notify({ message: `Resynced to host (${formatPartyTime(effectivePlaybackTime(fresh.playback))}).`, tone: 'default' });
        }).catch(() => {});
      }, 1500);
    } catch {
      applyRoomPlayback(room.playback, room.code, { force: true, forceSync: true });
      setSyncStatus('Synced to host');
    }
  }

  async function pushManualSync(paused: boolean) {
    if (!room || !memberId) return;
    try {
      const snapshot = queryLivePlayback({
        currentTime: room.playback.currentTime,
        paused,
        playbackRate: room.playback.playbackRate,
      });
      const res = await post<{ room: PartyRoom }>(`/api/party/${room.code}/state`, {
        memberId,
        mediaPath,
        title,
        currentTime: snapshot.currentTime,
        paused,
        playbackRate: snapshot.playbackRate,
      });
      setRoom(res.room);
      setSyncStatus(paused ? 'Auto-sync · Paused' : 'Auto-sync · Playing');
      window.dispatchEvent(new CustomEvent('afterframe-party-sync', {
        detail: { currentTime: snapshot.currentTime, paused, playbackRate: snapshot.playbackRate },
      }));
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not sync playback.');
    }
  }

  async function toggleHostOnly() {
    if (!room || !isHost) return;
    try {
      const res = await post<{ room: PartyRoom }>(`/api/party/${room.code}/state`, {
        memberId,
        hostOnly: !room.hostOnly,
      });
      setRoom(res.room);
    } catch { /* ignore */ }
  }

  async function sendChat(event: FormEvent) {
    event.preventDefault();
    if (!room || !memberId || !chatText.trim()) return;
    const text = chatText.trim();
    setChatText('');
    try {
      await post(`/api/party/${room.code}/chat`, { memberId, text });
    } catch { /* ignore */ }
  }

  async function sendReaction(reaction: string) {
    if (!room || !memberId) return;
    try {
      await post(`/api/party/${room.code}/chat`, { memberId, reaction });
    } catch { /* ignore */ }
  }

  async function leaveRoom() {
    if (room && memberId) {
      await post(`/api/party/${room.code}/leave`, { memberId }).catch(() => {});
    }
    writeStoredSession(null);
    setRoom(null);
    setMemberId('');
    setPanelOpen(false);
    setUnreadCount(0);
  }

  function copyInviteLink() {
    if (!room) return;
    const url = `${window.location.origin}${webHref(`party/${room.code}`)}`;
    void navigator.clipboard?.writeText(url).then(() => {
      notify({ message: `Copied invite link for room ${room.code}.`, tone: 'success' });
    }).catch(() => {});
  }

  // `tick` forces liveTimeLabel recomputation once per second while playing
  const liveTimeLabel = room && tick >= 0 ? formatPartyTime(effectivePlaybackTime(room.playback)) : '0:00';

  return {
    room,
    memberId,
    isHost,
    canControl,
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
    liveTimeLabel,
    createRoom,
    joinRoom,
    resyncToRoom,
    pushManualSync,
    toggleHostOnly,
    sendChat,
    sendReaction,
    leaveRoom,
    copyInviteLink,
  };
}

export function WatchPartyTrigger({ party }: Readonly<{ party: WatchPartyController }>) {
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

      {party.room ? (
        <button
          type="button"
          className={`af-button af-secondary af-control-compact af-topbar-btn is-active`}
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
          <Dialog.Trigger className="af-button af-secondary af-control-compact af-topbar-btn">
            <Icon name="user" size="sm" />
            <span>Watch Party</span>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Backdrop className="af-scrim" />
            <Dialog.Popup className="af-modal af-modal-structured af-party-modal" initialFocus={closeRef}>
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
            <span className={`af-party-live-dot ${party.room.playback.paused ? 'is-paused' : ''}`} aria-hidden="true" />
          </div>
          <p className="af-meta af-party-sync-line">
            {`${party.syncStatus} · ${party.liveTimeLabel} · ${party.room.members.length} watching`}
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
        {party.isHost && (
          <button
            type="button"
            className="af-button af-secondary af-control-compact"
            aria-pressed={party.room.hostOnly}
            onClick={() => void party.toggleHostOnly()}
          >
            {party.room.hostOnly ? 'Host-only' : 'All control'}
          </button>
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
