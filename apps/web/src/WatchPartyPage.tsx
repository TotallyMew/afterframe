import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { navigate, post, request, webHref } from './catalog';
import { PageHeading } from './Catalogue';
import { Icon } from './components';
import type { LibraryControls } from './library';
import {
  formatChatClock,
  partyQuickReactions,
  readStoredPartySession,
  writeStoredPartySession,
  type PartyMember,
  type PartyMessage,
  type PartyPlayback,
  type PartyRoom,
  type StoredPartySession,
} from './player/WatchParty';
import { useToast } from './Toast';

function isWatchPath(mediaPath: string | undefined): mediaPath is string {
  return Boolean(mediaPath && mediaPath.startsWith('/') && mediaPath !== '/');
}

function cleanPageLabel(): string {
  if (typeof document === 'undefined') return 'Afterframe';
  const raw = document.title.replace(/\s*·\s*Afterframe$/i, '').trim();
  if (!raw || raw.toLowerCase() === 'afterframe') return 'Home';
  return raw;
}

export function WatchPartyPage({
  initialCode = '',
  controls,
}: Readonly<{
  initialCode?: string;
  controls: LibraryControls;
}>) {
  const { notify } = useToast();
  const normalizedInitial = initialCode.trim().toUpperCase();
  const [displayName, setDisplayName] = useState(controls.account?.username || 'Viewer');
  const [joinCode, setJoinCode] = useState(normalizedInitial);
  const [room, setRoom] = useState<PartyRoom | null>(null);
  const [memberId, setMemberId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [chatText, setChatText] = useState('');
  const [floatingReaction, setFloatingReaction] = useState('');

  const memberIdRef = useRef('');
  memberIdRef.current = memberId;
  const logRef = useRef<HTMLDivElement>(null);

  const isHost = Boolean(room && memberId && room.hostId === memberId);
  const hostName = useMemo(
    () => room?.members.find(m => m.isHost)?.name || 'Host',
    [room],
  );
  const inviteUrl = room && typeof window !== 'undefined'
    ? `${window.location.origin}${webHref(`party/${room.code}`)}`
    : '';

  useEffect(() => {
    document.title = room ? `Watch Party · ${room.code} · Afterframe` : 'Watch Party · Afterframe';
  }, [room]);

  // Reattach stored active room session automatically
  useEffect(() => {
    const stored = readStoredPartySession();
    if (!stored) return;
    if (normalizedInitial && stored.code !== normalizedInitial) return;
    let active = true;
    void request<{ room: PartyRoom }>(`/api/party/${stored.code}`).then(({ room: existing }) => {
      if (!active || !existing) return;
      if (existing.members.some(m => m.id === stored.memberId)) {
        setMemberId(stored.memberId);
        setDisplayName(stored.name);
        setRoom(existing);
      } else {
        writeStoredPartySession(null);
      }
    }).catch(() => {
      if (active) writeStoredPartySession(null);
    });
    return () => { active = false; };
  }, [normalizedInitial]);

  // Live SSE room updates while in the lobby
  useEffect(() => {
    if (!room?.code || typeof EventSource === 'undefined') return;
    const code = room.code;
    let seenMediaPath = '';
    const source = new EventSource(`/api/party/${code}/events`);

    source.addEventListener('snapshot', event => {
      try {
        const next = JSON.parse((event as MessageEvent).data) as PartyRoom;
        seenMediaPath = next.playback.mediaPath || '';
        setRoom(next);
      } catch { /* ignore */ }
    });
    source.addEventListener('browsing', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { browsing?: string };
        setRoom(curr => curr ? { ...curr, playback: { ...curr.playback, browsing: payload.browsing ?? '' } } : curr);
      } catch { /* ignore */ }
    });
    source.addEventListener('playback', event => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as {
          playback: PartyPlayback;
          hostOnly: boolean;
          heartbeat?: boolean;
        };
        const prevPath = seenMediaPath;
        seenMediaPath = payload.playback.mediaPath || '';
        setRoom(curr => curr ? { ...curr, playback: payload.playback, hostOnly: payload.hostOnly } : curr);
        // Never yank a user out of the lobby on periodic host heartbeats; only jump when a new video launches
        if (!payload.heartbeat && payload.playback.actorId !== memberIdRef.current && isWatchPath(payload.playback.mediaPath) && payload.playback.mediaPath !== prevPath) {
          notify({ message: `Starting “${payload.playback.title}” with the party…`, tone: 'success' });
          navigate(`${payload.playback.mediaPath}?party=${code}`);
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
      } catch { /* ignore */ }
    });
    source.addEventListener('reaction', event => {
      try {
        const msg = JSON.parse((event as MessageEvent).data) as PartyMessage;
        if (msg.reaction) {
          setFloatingReaction(`${msg.name} ${msg.reaction}`);
          window.setTimeout(() => setFloatingReaction(''), 2400);
        }
      } catch { /* ignore */ }
    });

    return () => source.close();
  }, [room?.code, notify]);

  const chatMessages = useMemo(
    () => (room ? room.messages.filter(m => Boolean(m.text)) : []),
    [room],
  );

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatMessages.length]);

  async function createRoom() {
    setBusy(true);
    setError('');
    try {
      const cleanName = displayName.trim() || 'Host';
      const res = await post<{ code: string; memberId: string; room: PartyRoom }>('/api/party', {
        hostName: cleanName,
        mediaPath: '',
        title: 'Choosing what to watch',
        currentTime: 0,
        paused: true,
      });
      setMemberId(res.memberId);
      setRoom(res.room);
      writeStoredPartySession({ code: res.code, memberId: res.memberId, name: cleanName });
      navigate(`party/${res.code}`);
      notify({ message: `Watch Party ${res.code} ready. Share the invite link and browse Afterframe normally!`, tone: 'success' });
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not create Watch Party.');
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
      const cleanName = displayName.trim() || 'Guest';
      const res = await post<{ code: string; memberId: string; room: PartyRoom }>(`/api/party/${code}/join`, {
        name: cleanName,
      });
      setMemberId(res.memberId);
      setRoom(res.room);
      writeStoredPartySession({ code: res.code, memberId: res.memberId, name: cleanName });
      if (isWatchPath(res.room.playback.mediaPath)) {
        notify({ message: `Joined Watch Party ${res.code}. Syncing into playback…`, tone: 'success' });
        navigate(`${res.room.playback.mediaPath}?party=${res.code}`);
      } else {
        navigate(`party/${res.code}`);
        notify({ message: `Joined Watch Party ${res.code}. Waiting in the lobby.`, tone: 'success' });
      }
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Room not found.');
    } finally {
      setBusy(false);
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
    writeStoredPartySession(null);
    setRoom(null);
    setMemberId('');
    navigate('party');
  }

  function copyInviteLink() {
    if (!room || !inviteUrl) return;
    void navigator.clipboard?.writeText(inviteUrl).then(() => {
      notify({ message: `Copied invite link for room ${room.code}.`, tone: 'success' });
    }).catch(() => {});
  }

  return (
    <div className="af-wrap af-directory af-party-lobby-page">
      {floatingReaction && (
        <div className="af-party-reaction-stack" aria-live="polite">
          <div className="af-party-reaction-toast">{floatingReaction}</div>
        </div>
      )}

      <PageHeading title={room ? `Watch Party · ${room.code}` : 'Watch Party'}>
        {room
          ? (isHost
            ? 'Send the invite link to friends, then browse Afterframe as usual — clicking any movie or episode syncs everyone in.'
            : `Hang out in the lobby while ${hostName} picks what to watch. Playback will open automatically when they start.`)
          : 'Create a Watch Party, share the link so friends can wait in the lobby, then browse Afterframe normally and click play.'}
      </PageHeading>

      {!room ? (
        <div className="af-couch-grid">
          <section className="af-couch-card">
            <h2>Create a Watch Party</h2>
            <p className="af-meta">
              Start a room right away. Send the link to friends so they can sit in the lobby while you browse Afterframe as usual.
            </p>
            <label className="af-pick-field">
              <span>Your display name</span>
              <input
                className="af-input"
                maxLength={32}
                value={displayName}
                onChange={e => setDisplayName(e.target.value)}
              />
            </label>
            <button type="button" className="af-button af-primary" disabled={busy} onClick={() => void createRoom()}>
              Create Watch Party
            </button>
          </section>

          <section className="af-couch-card">
            <h2>Join a friend’s lobby</h2>
            <p className="af-meta">
              Enter their 6-character code to sit in the lobby — or jump straight into synced playback if they already started.
            </p>
            <form className="af-party-setup" onSubmit={e => void joinRoom(e)}>
              <label className="af-pick-field">
                <span>Your display name</span>
                <input
                  className="af-input"
                  maxLength={32}
                  value={displayName}
                  onChange={e => setDisplayName(e.target.value)}
                />
              </label>
              <div className="af-party-join-form">
                <label className="af-pick-field">
                  <span>6-character room code</span>
                  <input
                    className="af-input af-party-code-input"
                    maxLength={6}
                    placeholder="ABCDEF"
                    value={joinCode}
                    onChange={e => setJoinCode(e.target.value.toUpperCase())}
                  />
                </label>
                <button type="submit" className="af-button af-secondary" disabled={busy}>
                  Join room
                </button>
              </div>
            </form>
            {error && <p className="af-meta" role="alert">{error}</p>}
          </section>
        </div>
      ) : (
        <div className="af-party-lobby-grid">
          <section className="af-party-waiting-card" aria-label="Watch Party lobby">
            <div className="af-party-waiting-top">
              <div className="af-pair-badge">
                <span className="af-meta">Room code</span>
                <strong className="af-pair-code">{room.code}</strong>
              </div>
              <div className="af-party-waiting-status">
                {isWatchPath(room.playback.mediaPath) ? (
                  <>
                    <h2>{`Now playing: ${room.playback.title}`}</h2>
                    <p className="af-meta">Playback is live for this Watch Party.</p>
                    <div className="af-actions">
                      <a
                        className="af-button af-primary"
                        href={`${room.playback.mediaPath}?party=${room.code}`}
                      >
                        <Icon name="play" size="sm" />
                        <span>Join video</span>
                      </a>
                    </div>
                  </>
                ) : isHost ? (
                  <>
                    <h2>Ready when you are</h2>
                    <p className="af-meta">
                      Share your invite link below, then browse Afterframe as usual. The moment you click Watch on any movie or episode, everyone in the lobby syncs right into playback.
                    </p>
                    <div className="af-actions">
                      <a className="af-button af-primary" href={webHref('home')}>
                        Browse Afterframe
                      </a>
                      <button type="button" className="af-button af-secondary" onClick={copyInviteLink}>
                        Copy invite link
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <h2>{`Waiting for ${hostName} to pick what to watch`}</h2>
                    <p className="af-meta">
                      {room.playback.browsing
                        ? `${hostName} is browsing ${room.playback.browsing}…`
                        : `You’ll jump into playback automatically as soon as ${hostName} starts an episode or movie.`}
                    </p>
                  </>
                )}
              </div>
            </div>

            {isHost && (
              <div className="af-party-invite-row">
                <span className="af-meta">Invite link</span>
                <code className="af-party-invite-url">{inviteUrl}</code>
                <button type="button" className="af-button af-secondary af-control-compact" onClick={copyInviteLink}>
                  Copy link
                </button>
              </div>
            )}

            <div className="af-party-lobby-members-block">
              <span className="af-meta">{`In the lobby (${room.members.length})`}</span>
              <div className="af-party-members" aria-label="Viewers in room">
                {room.members.map(member => (
                  <span key={member.id} className={`af-party-member-chip ${member.isHost ? 'is-host' : ''}`}>
                    {member.name}{member.isHost ? ' · Host' : ''}
                  </span>
                ))}
              </div>
            </div>

            <div className="af-party-panel-actions">
              {!isHost && (
                <button type="button" className="af-button af-secondary af-control-compact" onClick={copyInviteLink}>
                  Copy invite link
                </button>
              )}
              {isHost && (
                <button
                  type="button"
                  className="af-button af-secondary af-control-compact"
                  aria-pressed={room.hostOnly}
                  onClick={() => void toggleHostOnly()}
                >
                  {room.hostOnly ? 'Host-only controls' : 'Everyone can control'}
                </button>
              )}
              <button type="button" className="af-button af-secondary af-control-compact af-danger-link" onClick={() => void leaveRoom()}>
                Leave room
              </button>
            </div>
            {error && <p className="af-meta" role="alert">{error}</p>}
          </section>

          <aside className="af-party-panel af-party-lobby-chat" aria-label="Watch Party lobby chat">
            <header className="af-party-panel-header">
              <div className="af-party-panel-heading">
                <h2>Lobby chat</h2>
                <p className="af-meta af-party-sync-line">{`${room.members.length} ${room.members.length === 1 ? 'person' : 'people'} here`}</p>
              </div>
            </header>

            <div className="af-party-chat-log af-party-panel-log" ref={logRef} aria-live="polite">
              {chatMessages.length === 0 ? (
                <p className="af-meta af-party-empty">
                  Chat while everyone joins and decides what to watch.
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
                {partyQuickReactions.map(emoji => (
                  <button key={emoji} type="button" className="af-pacing-pill" onClick={() => void sendReaction(emoji)}>
                    {emoji}
                  </button>
                ))}
              </div>
              <form className="af-party-chat-form" onSubmit={e => void sendChat(e)}>
                <input
                  className="af-input"
                  maxLength={280}
                  placeholder="Message the lobby…"
                  value={chatText}
                  onChange={e => setChatText(e.target.value)}
                />
                <button type="submit" className="af-button af-primary af-control-compact">Send</button>
              </form>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

/**
 * Persistent Watch Party bar shown while browsing Afterframe normally outside the player & lobby.
 * Keeps SSE connected so when anyone starts an episode/movie, every member jumps in together,
 * and shares the host's live browsing page with friends sitting in the lobby.
 */
export function WatchPartyGlobalHost({
  isPlayer,
  isPartyPage,
}: Readonly<{
  isPlayer: boolean;
  isPartyPage: boolean;
}>) {
  const { notify } = useToast();
  const [session, setSession] = useState<StoredPartySession | null>(readStoredPartySession);
  const [room, setRoom] = useState<PartyRoom | null>(null);

  useEffect(() => {
    const onChange = (event: Event) => {
      setSession((event as CustomEvent<StoredPartySession | null>).detail ?? null);
    };
    window.addEventListener('afterframe-party-session-change', onChange);
    return () => window.removeEventListener('afterframe-party-session-change', onChange);
  }, []);

  useEffect(() => {
    if (!session || isPlayer || isPartyPage) {
      setRoom(null);
      return;
    }
    let active = true;
    void request<{ room: PartyRoom }>(`/api/party/${session.code}`).then(({ room: existing }) => {
      if (!active || !existing) return;
      if (existing.members.some(m => m.id === session.memberId)) {
        setRoom(existing);
      } else {
        writeStoredPartySession(null);
      }
    }).catch(() => {
      if (active) writeStoredPartySession(null);
    });

    if (typeof EventSource === 'undefined') return () => { active = false; };
    let seenMediaPath = '';
    const source = new EventSource(`/api/party/${session.code}/events`);
    source.addEventListener('snapshot', event => {
      if (!active) return;
      try {
        const next = JSON.parse((event as MessageEvent).data) as PartyRoom;
        seenMediaPath = next.playback.mediaPath || '';
        setRoom(next);
      } catch { /* ignore */ }
    });
    source.addEventListener('members', event => {
      if (!active) return;
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { members: PartyMember[]; hostId?: string };
        setRoom(curr => curr ? { ...curr, members: payload.members, hostId: payload.hostId ?? curr.hostId } : curr);
      } catch { /* ignore */ }
    });
    source.addEventListener('playback', event => {
      if (!active) return;
      try {
        const payload = JSON.parse((event as MessageEvent).data) as {
          playback: PartyPlayback;
          hostOnly: boolean;
          heartbeat?: boolean;
        };
        const prevPath = seenMediaPath;
        seenMediaPath = payload.playback.mediaPath || '';
        setRoom(curr => curr ? { ...curr, playback: payload.playback, hostOnly: payload.hostOnly } : curr);
        if (!payload.heartbeat && payload.playback.actorId !== session.memberId && isWatchPath(payload.playback.mediaPath) && payload.playback.mediaPath !== prevPath) {
          notify({ message: `Starting “${payload.playback.title}” with Watch Party ${session.code}…`, tone: 'success' });
          navigate(`${payload.playback.mediaPath}?party=${session.code}`);
        }
      } catch { /* ignore */ }
    });

    return () => {
      active = false;
      source.close();
    };
  }, [session, isPlayer, isPartyPage, notify]);

  const isHostInBar = Boolean(session && room && room.hostId === session.memberId);

  // Share the host's current browsing location with friends waiting in the lobby
  useEffect(() => {
    if (!session || !isHostInBar || isPlayer || isPartyPage) return;
    let timer = 0;
    const reportBrowsing = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void post(`/api/party/${session.code}/state`, {
          memberId: session.memberId,
          browsing: cleanPageLabel(),
        }).catch(() => {});
      }, 350);
    };
    reportBrowsing();
    window.addEventListener('afterframe-navigate', reportBrowsing);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('afterframe-navigate', reportBrowsing);
    };
  }, [session, isHostInBar, isPlayer, isPartyPage]);

  if (!session || !room || isPlayer || isPartyPage) return null;

  const hasVideo = isWatchPath(room.playback.mediaPath);
  const others = room.members.filter(m => m.id !== session.memberId);

  async function leave() {
    if (!session) return;
    await post(`/api/party/${session.code}/leave`, { memberId: session.memberId }).catch(() => {});
    writeStoredPartySession(null);
    setRoom(null);
  }

  function copyLink() {
    if (!session) return;
    const url = `${window.location.origin}${webHref(`party/${session.code}`)}`;
    void navigator.clipboard?.writeText(url).then(() => {
      notify({ message: `Copied invite link for room ${session.code}.`, tone: 'success' });
    }).catch(() => {});
  }

  return (
    <aside className="af-party-global-bar" aria-label={`Active Watch Party ${room.code}`}>
      <div className="af-party-global-copy">
        <span className="af-party-live-dot" aria-hidden="true" />
        <strong className="af-tabular">{`Watch Party · ${room.code}`}</strong>
        <span className="af-meta">
          {others.length > 0
            ? `${others.map(m => m.name).join(', ')} in lobby · Click any movie or episode to start together`
            : 'Click any movie or episode to start together, or share the invite link'}
        </span>
      </div>
      <div className="af-party-global-actions">
        {hasVideo && (
          <a className="af-button af-primary af-control-compact" href={`${room.playback.mediaPath}?party=${room.code}`}>
            Rejoin video
          </a>
        )}
        <button type="button" className="af-button af-secondary af-control-compact" onClick={copyLink}>
          Copy invite link
        </button>
        <a className="af-button af-secondary af-control-compact" href={webHref(`party/${room.code}`)}>
          Lobby
        </a>
        <button type="button" className="af-button af-secondary af-control-compact af-danger-link" onClick={() => void leave()}>
          Leave
        </button>
      </div>
    </aside>
  );
}
