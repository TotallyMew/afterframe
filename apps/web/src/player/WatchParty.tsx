import { Dialog } from '@base-ui/react/dialog';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { navigate, post, webHref } from '../catalog';
import { Icon } from '../components';
import { ModalToastHost, useToast } from '../Toast';

interface PartyMember {
  id: string;
  name: string;
  isHost: boolean;
}

interface PartyPlayback {
  mediaPath: string;
  title: string;
  currentTime: number;
  paused: boolean;
  playbackRate: number;
  actorId: string;
  updatedAt: number;
}

interface PartyMessage {
  id: string;
  memberId: string;
  name: string;
  text?: string;
  reaction?: string;
  at: number;
}

interface PartyRoom {
  code: string;
  hostId: string;
  hostOnly: boolean;
  playback: PartyPlayback;
  members: PartyMember[];
  messages: PartyMessage[];
}

const quickReactions = ['👏', '🔥', '😮', '😂', '❤️'] as const;

export function WatchPartyButton({
  title,
  mediaPath,
  defaultName,
}: Readonly<{
  title: string;
  mediaPath: string;
  defaultName: string;
}>) {
  const { notify } = useToast();
  const initialPartyCode = typeof window !== 'undefined'
    ? (new URLSearchParams(window.location.search).get('party') || '').trim().toUpperCase()
    : '';
  const [open, setOpen] = useState(Boolean(initialPartyCode));
  const [displayName, setDisplayName] = useState(defaultName || 'Viewer');
  const [joinCode, setJoinCode] = useState(initialPartyCode);
  const [room, setRoom] = useState<PartyRoom | null>(null);
  const [memberId, setMemberId] = useState('');
  const [chatText, setChatText] = useState('');
  const [floatingReaction, setFloatingReaction] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const memberIdRef = useRef('');
  memberIdRef.current = memberId;

  const isHost = Boolean(room && memberId && room.hostId === memberId);

  useEffect(() => {
    if (!room?.code || typeof EventSource === 'undefined') return;
    const source = new EventSource(`/api/party/${room.code}/events`);

    const applyPlayback = (playback: PartyPlayback) => {
      if (playback.actorId === memberIdRef.current) return;
      if (playback.mediaPath && playback.mediaPath !== window.location.pathname) {
        navigate(`${playback.mediaPath}?party=${room.code}`);
      }
      window.dispatchEvent(new CustomEvent('afterframe-party-sync', { detail: playback }));
    };

    source.addEventListener('snapshot', event => {
      try {
        const next = JSON.parse((event as MessageEvent).data) as PartyRoom;
        setRoom(next);
      } catch { /* ignore */ }
    });
    source.addEventListener('playback', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { playback: PartyPlayback; hostOnly: boolean };
        setRoom(curr => curr ? { ...curr, playback: payload.playback, hostOnly: payload.hostOnly } : curr);
        applyPlayback(payload.playback);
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
      } catch { /* ignore */ }
    });
    source.addEventListener('reaction', event => {
      try {
        const msg = JSON.parse((event as MessageEvent).data) as PartyMessage;
        if (msg.reaction) {
          setFloatingReaction(`${msg.name}: ${msg.reaction}`);
          window.setTimeout(() => setFloatingReaction(''), 2400);
        }
      } catch { /* ignore */ }
    });

    return () => source.close();
  }, [room?.code]);

  async function createRoom() {
    setBusy(true);
    setError('');
    try {
      const res = await post<{ code: string; memberId: string; room: PartyRoom }>('/api/party', {
        hostName: displayName.trim() || 'Host',
        mediaPath,
        title,
        currentTime: 0,
        paused: true,
      });
      setMemberId(res.memberId);
      setRoom(res.room);
      notify({ message: `Watch Party ${res.code} created.`, tone: 'success' });
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not create room.');
    } finally {
      setBusy(false);
    }
  }

  async function joinRoom(event: FormEvent) {
    event.preventDefault();
    const code = joinCode.trim().toUpperCase();
    if (code.length !== 6) {
      setError('Enter a 6-character room code.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await post<{ code: string; memberId: string; room: PartyRoom }>(`/api/party/${code}/join`, {
        name: displayName.trim() || 'Guest',
      });
      setMemberId(res.memberId);
      setRoom(res.room);
      notify({ message: `Joined Watch Party ${res.code}.`, tone: 'success' });
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Room not found.');
    } finally {
      setBusy(false);
    }
  }

  async function syncNow(paused: boolean) {
    if (!room || !memberId) return;
    try {
      const video = document.querySelector<HTMLVideoElement>('video');
      const snapshot = {
        currentTime: video && Number.isFinite(video.currentTime) ? video.currentTime : room.playback.currentTime,
        paused,
        playbackRate: video?.playbackRate || 1,
      };
      window.dispatchEvent(new CustomEvent('afterframe-query-playback', { detail: snapshot }));
      const res = await post<{ room: PartyRoom }>(`/api/party/${room.code}/state`, {
        memberId,
        mediaPath,
        title,
        currentTime: snapshot.currentTime,
        paused,
        playbackRate: snapshot.playbackRate,
      });
      setRoom(res.room);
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
    setRoom(null);
    setMemberId('');
  }

  function copyInviteLink() {
    if (!room) return;
    const url = `${window.location.origin}${webHref(mediaPath.replace(/^\//, ''))}?party=${room.code}`;
    void navigator.clipboard?.writeText(url).then(() => {
      notify({ message: `Copied invite link for room ${room.code}.`, tone: 'success' });
    }).catch(() => {});
  }

  return (
    <>
      {floatingReaction && <div className="af-party-reaction-toast" aria-live="polite">{floatingReaction}</div>}
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger className={`af-button af-secondary af-control-compact af-topbar-btn ${room ? 'is-active' : ''}`}>
          <Icon name="user" size="sm" />
          <span>{room ? `Party · ${room.code} (${room.members.length})` : 'Watch Party'}</span>
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Backdrop className="af-scrim" />
          <Dialog.Popup className="af-modal af-modal-structured af-party-modal" initialFocus={closeRef}>
            <header className="af-settings-header">
              <div>
                <Dialog.Title>{room ? `Watch Party · ${room.code}` : 'Watch Party'}</Dialog.Title>
                <p className="af-meta">
                  {room ? `${room.members.length} ${room.members.length === 1 ? 'viewer' : 'viewers'} synced on “${room.playback.title}”` : 'Watch in sync with friends on this Afterframe server.'}
                </p>
              </div>
              <Dialog.Close ref={closeRef} className="af-icon-button" aria-label="Close Watch Party">
                <Icon name="close" />
              </Dialog.Close>
            </header>

            <div className="af-pick-body">
              {!room ? (
                <div className="af-party-setup">
                  <label className="af-pick-field">
                    <span>Your display name</span>
                    <input className="af-input" maxLength={32} value={displayName} onChange={e => setDisplayName(e.target.value)} />
                  </label>
                  <button type="button" className="af-button af-primary" disabled={busy} onClick={() => void createRoom()}>
                    Start a new Watch Party
                  </button>
                  <hr className="af-party-divider" />
                  <form className="af-party-join-form" onSubmit={e => void joinRoom(e)}>
                    <label className="af-pick-field">
                      <span>Join with 6-character code</span>
                      <input
                        className="af-input af-party-code-input"
                        maxLength={6}
                        placeholder="ABCDEF"
                        value={joinCode}
                        onChange={e => setJoinCode(e.target.value.toUpperCase())}
                      />
                    </label>
                    <button type="submit" className="af-button af-secondary" disabled={busy}>Join room</button>
                  </form>
                  {error && <p className="af-meta" role="alert">{error}</p>}
                </div>
              ) : (
                <div className="af-party-room">
                  <div className="af-party-controls-bar">
                    <button type="button" className="af-button af-primary af-control-compact" onClick={() => void syncNow(false)}>
                      <Icon name="play" size="sm" />
                      <span>Sync Play</span>
                    </button>
                    <button type="button" className="af-button af-secondary af-control-compact" onClick={() => void syncNow(true)}>
                      <span>Sync Pause</span>
                    </button>
                    <button type="button" className="af-button af-secondary af-control-compact" onClick={copyInviteLink}>
                      Copy invite link
                    </button>
                    {isHost && (
                      <button type="button" className="af-text-link" onClick={() => void toggleHostOnly()}>
                        {room.hostOnly ? 'Host-only controls: ON' : 'Everyone can control'}
                      </button>
                    )}
                    <button type="button" className="af-text-link af-danger-link" onClick={() => void leaveRoom()}>
                      Leave
                    </button>
                  </div>

                  <div className="af-party-members">
                    {room.members.map(member => (
                      <span key={member.id} className={`af-whats-new-badge ${member.isHost ? 'is-latest' : ''}`}>
                        {member.name}{member.isHost ? ' (Host)' : ''}
                      </span>
                    ))}
                  </div>

                  <div className="af-party-reactions" role="group" aria-label="Quick reactions">
                    {quickReactions.map(emoji => (
                      <button key={emoji} type="button" className="af-pacing-pill" onClick={() => void sendReaction(emoji)}>
                        {emoji}
                      </button>
                    ))}
                  </div>

                  <div className="af-party-chat-log" aria-live="polite">
                    {room.messages.length === 0 ? (
                      <p className="af-meta">No messages yet. Say hi!</p>
                    ) : (
                      room.messages.map(msg => (
                        <p key={msg.id} className="af-party-chat-line">
                          <strong>{msg.name}:</strong> {msg.text ?? msg.reaction}
                        </p>
                      ))
                    )}
                  </div>

                  <form className="af-party-chat-form" onSubmit={e => void sendChat(e)}>
                    <input
                      className="af-input"
                      maxLength={280}
                      placeholder="Send a message to the room…"
                      value={chatText}
                      onChange={e => setChatText(e.target.value)}
                    />
                    <button type="submit" className="af-button af-primary af-control-compact">Send</button>
                  </form>
                  {error && <p className="af-meta" role="alert">{error}</p>}
                </div>
              )}
            </div>
            <ModalToastHost />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
