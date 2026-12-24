import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  libraryItemHref, normalizeTitles, post, request, RequestError, resumeHref, titleHref, webHref,
  type RawTitle, type Title,
} from './catalog';
import { PageHeading } from './DirectoryChrome';
import { Artwork, Icon } from './components';
import { resumeEntries, type LibraryControls, type SavedTitle } from './library';

interface ScreenItem {
  label: string;
  kind: string;
  href: string;
}

interface NowPlayingState {
  path: string;
  title: string;
  mediaKey: string;
  paused: boolean;
  isPlaying?: boolean;
  focusedLabel?: string;
  focusedKind?: string;
  screenItems?: ScreenItem[];
}

interface PairInfo {
  code: string;
  paired: boolean;
  nowPlaying: NowPlayingState;
}

const quickDestinations = [
  ['Home', 'home'],
  ['Movies', 'movies'],
  ['TV Shows', 'tv'],
  ['Anime', 'anime'],
  ['Library', 'watchlist'],
] as const;

function isSafeInternalPath(path: string | undefined): path is string {
  return Boolean(path && path.startsWith('/') && !path.startsWith('//') && !path.includes('\\'));
}

function readStoredRemoteToken(code: string): string {
  try {
    return sessionStorage.getItem(`afterframe.remoteToken.${code}`) || '';
  } catch {
    return '';
  }
}

function writeStoredRemoteToken(code: string, token: string): void {
  try {
    if (token) sessionStorage.setItem(`afterframe.remoteToken.${code}`, token);
    else sessionStorage.removeItem(`afterframe.remoteToken.${code}`);
  } catch { /* ignore */ }
}

function cleanRemoteHref(href: string): string {
  try {
    const parsed = new URL(href, window.location.origin);
    parsed.searchParams.delete('back');
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return href;
  }
}

function vibrateTap() {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(12);
    }
  } catch { /* ignore */ }
}

export function RemoteCompanionPage({ initialCode = '', controls }: Readonly<{ initialCode?: string; controls: LibraryControls }>) {
  const [codeInput, setCodeInput] = useState(initialCode.toUpperCase());
  const [connectedCode, setConnectedCode] = useState(initialCode.length === 6 ? initialCode.toUpperCase() : '');
  const [remoteToken, setRemoteToken] = useState(() => (initialCode.length === 6 ? readStoredRemoteToken(initialCode.toUpperCase()) : ''));
  const [tab, setTab] = useState<'remote' | 'send' | 'companion'>('remote');
  const [pairInfo, setPairInfo] = useState<PairInfo | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Title[]>([]);
  const [searching, setSearching] = useState(false);
  const [sending, setSending] = useState('');
  const [error, setError] = useState('');
  const pairPromiseRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    document.title = 'Phone Remote · Afterframe';
  }, []);

  // Subscribe to real-time TV state via SSE + initial fetch (with safe fallback polling)
  useEffect(() => {
    if (!connectedCode) return;
    let active = true;
    const fetchInfo = () => {
      void request<PairInfo>(`/api/pair/${connectedCode}`)
        .then(info => { if (active) { setPairInfo(info); setError(''); } })
        .catch(() => { if (active) setError('TV session not found or expired.'); });
    };
    fetchInfo();
    const existingToken = readStoredRemoteToken(connectedCode);
    if (!existingToken) {
      const pairing = post<{ ok?: boolean; remoteToken?: string; nowPlaying?: NowPlayingState }>(`/api/pair/${connectedCode}/command`, { type: 'pair' })
        .then(res => {
          if (!active) return;
          if (res?.remoteToken) {
            writeStoredRemoteToken(connectedCode, res.remoteToken);
            setRemoteToken(res.remoteToken);
          }
          if (res?.nowPlaying) setPairInfo(prev => prev ? { ...prev, paired: true, nowPlaying: res.nowPlaying! } : prev);
        })
        .catch(() => { /* ignore until command fails */ })
        .finally(() => {
          if (pairPromiseRef.current === pairing) pairPromiseRef.current = null;
        });
      pairPromiseRef.current = pairing;
    } else {
      pairPromiseRef.current = null;
      setRemoteToken(existingToken);
    }

    let pollTimer = 0;
    let streaming = false;
    let source: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      source = new EventSource(`/api/pair/${connectedCode}/events`);
      source.addEventListener('state', event => {
        if (!active) return;
        try {
          const next = JSON.parse((event as MessageEvent).data) as PairInfo;
          if (next?.nowPlaying) {
            streaming = true;
            setPairInfo(next);
            setError('');
          }
        } catch { /* ignore */ }
      });
      source.onerror = () => {
        streaming = false;
        void request<PairInfo>(`/api/pair/${connectedCode}`).catch(err => {
          if (!active) return;
          if (err instanceof RequestError && err.status === 404) {
            source?.close();
            window.clearInterval(pollTimer);
            writeStoredRemoteToken(connectedCode, '');
            setRemoteToken('');
            setPairInfo(null);
            setError('TV session ended (server restarted or expired). Pair again from TV & Remote.');
          }
        });
      };
    }
    // The stream sends the complete current state again on every reconnect.
    const fallback = () => { if (!streaming && !document.hidden) fetchInfo(); };
    document.addEventListener('visibilitychange', fallback);
    pollTimer = window.setInterval(fallback, 15_000);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', fallback);
      source?.close();
      window.clearInterval(pollTimer);
    };
  }, [connectedCode]);

  async function sendCmd(type: string, extra: { action?: string; href?: string } = {}, feedback?: string) {
    if (!connectedCode) return;
    vibrateTap();
    setError('');
    if (feedback) setSending(feedback);
    try {
      await pairPromiseRef.current;
      const token = remoteToken || readStoredRemoteToken(connectedCode);
      const res = await post<{ ok?: boolean; remoteToken?: string; nowPlaying?: NowPlayingState }>(
        `/api/pair/${connectedCode}/command`,
        { type, ...extra, ...(token ? { remoteToken: token } : {}) },
      );
      if (res?.remoteToken) {
        writeStoredRemoteToken(connectedCode, res.remoteToken);
        setRemoteToken(res.remoteToken);
      }
      if (res?.nowPlaying) {
        setPairInfo(prev => prev ? { ...prev, paired: true, nowPlaying: res.nowPlaying! } : prev);
      }
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Could not send command.');
    } finally {
      if (feedback) {
        window.setTimeout(() => setSending(cur => cur === feedback ? '' : cur), 1200);
      }
    }
  }

  function handleConnect(event: FormEvent) {
    event.preventDefault();
    const clean = codeInput.trim().toUpperCase();
    if (clean.length !== 6) {
      setError('Enter the 6-character pairing code shown on your TV.');
      return;
    }
    setError('');
    setConnectedCode(clean);
  }

  async function handleSearch(event: FormEvent) {
    event.preventDefault();
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    try {
      const res = await request<{ results: RawTitle[] }>(`/api/search?q=${encodeURIComponent(q)}`);
      setResults(normalizeTitles(res.results).slice(0, 12));
    } catch {
      setResults([]);
    } finally {
      setSearching(false);
    }
  }

  const quickLibraryItems = useMemo(() => {
    const seen = new Set<string>();
    const out: { key: string; title: string; subtitle: string; poster?: string; openHref: string; watchHref?: string }[] = [];
    for (const [mediaKey, entry] of resumeEntries(controls.library).slice(0, 6)) {
      if (seen.has(entry.item.key)) continue;
      seen.add(entry.item.key);
      out.push({
        key: entry.item.key,
        title: entry.item.title,
        subtitle: entry.episode ? `Resume S${entry.episode.season} E${entry.episode.number}` : 'Resume watching',
        poster: entry.item.poster,
        openHref: cleanRemoteHref(libraryItemHref(entry.item)),
        watchHref: cleanRemoteHref(resumeHref(entry.item, mediaKey, entry.episode)),
      });
    }
    const savedVideos = Object.values(controls.library.saved)
      .filter((item): item is SavedTitle & Title => item.type !== 'comic')
      .sort((a, b) => (b.updated ?? b.added) - (a.updated ?? a.added));
    for (const item of savedVideos) {
      if (out.length >= 10) break;
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      out.push({
        key: item.key,
        title: item.title,
        subtitle: item.year || (item.type === 'tv' ? 'Series' : 'Movie'),
        poster: item.poster,
        openHref: cleanRemoteHref(libraryItemHref(item)),
      });
    }
    return out;
  }, [controls.library]);

  const now = pairInfo?.nowPlaying;
  const isPlaying = Boolean(now?.isPlaying);
  const screenItems = now?.screenItems ?? [];
  const activeNote = now?.mediaKey ? controls.library.notes?.[now.mediaKey] : undefined;

  const screenPickerDeck = screenItems.length > 0 ? (
    <section className="af-remote-panel" aria-label="On this TV screen">
      <div className="af-remote-panel-head">
        <span>On this TV screen</span>
        <span className="af-meta">Tap to open</span>
      </div>
      <div className="af-remote-screen-items">
        {screenItems.map(item => {
          const isCurrent = Boolean(now?.focusedLabel && now.focusedLabel === item.label);
          return (
            <button
              key={`${item.href}-${item.label}`}
              type="button"
              className={`af-remote-screen-item ${isCurrent ? 'is-selected' : ''}`}
              onClick={() => void sendCmd('navigate', { href: item.href }, `Opening ${item.label}`)}
            >
              <span className="af-remote-screen-item-label">{item.label}</span>
              <span className="af-meta">{item.kind}</span>
            </button>
          );
        })}
      </div>
    </section>
  ) : null;

  const playbackDeck = (
    <section className="af-remote-panel" aria-label="Playback controls">
      <div className="af-remote-panel-head">
        <span>Playback</span>
        {isPlaying && <span className="af-meta">{now?.paused ? 'Paused' : 'Playing'}</span>}
      </div>
      <div className="af-remote-transport">
        <button type="button" className="af-button af-secondary af-control-compact" data-allow-rapid-click="" onClick={() => void sendCmd('playback', { action: 'seek-back' }, 'Rewind 10s')}>
          -10s
        </button>
        <button type="button" className="af-button af-primary af-control-compact" onClick={() => void sendCmd('playback', { action: 'toggle-play' }, now?.paused ? 'Play' : 'Pause')}>
          {isPlaying ? (now?.paused ? 'Play' : 'Pause') : 'Play / Pause'}
        </button>
        <button type="button" className="af-button af-secondary af-control-compact" data-allow-rapid-click="" onClick={() => void sendCmd('playback', { action: 'seek-forward' }, 'Forward 10s')}>
          +10s
        </button>
      </div>
      <div className="af-remote-transport-sub">
        <button type="button" className="af-button af-secondary af-control-compact" onClick={() => void sendCmd('playback', { action: 'subtitles' }, 'Subtitles')}>
          Subtitles
        </button>
        <button type="button" className="af-button af-secondary af-control-compact" onClick={() => void sendCmd('playback', { action: 'mute' }, 'Mute')}>
          Mute
        </button>
        <button type="button" className="af-button af-secondary af-control-compact" onClick={() => void sendCmd('playback', { action: 'fullscreen' }, 'Fullscreen')}>
          Fullscreen
        </button>
      </div>
    </section>
  );

  const dpadDeck = (
    <section className="af-remote-panel af-remote-dpad-panel" aria-label="TV directional controls">
      <div className="af-dpad" role="group" aria-label="Directional pad">
        <button type="button" className="af-dpad-btn af-dpad-up" aria-label="Move up" data-allow-rapid-click="" onClick={() => void sendCmd('dpad', { action: 'up' })}>
          <span className="af-dpad-arrow is-up"><Icon name="left" size="md" /></span>
        </button>
        <button type="button" className="af-dpad-btn af-dpad-left" aria-label="Move left" data-allow-rapid-click="" onClick={() => void sendCmd('dpad', { action: 'left' })}>
          <Icon name="left" size="md" />
        </button>
        <button type="button" className="af-dpad-btn af-dpad-ok" onClick={() => void sendCmd('dpad', { action: 'ok' }, 'OK')}>
          OK
        </button>
        <button type="button" className="af-dpad-btn af-dpad-right" aria-label="Move right" data-allow-rapid-click="" onClick={() => void sendCmd('dpad', { action: 'right' })}>
          <Icon name="right" size="md" />
        </button>
        <button type="button" className="af-dpad-btn af-dpad-down" aria-label="Move down" data-allow-rapid-click="" onClick={() => void sendCmd('dpad', { action: 'down' })}>
          <span className="af-dpad-arrow is-down"><Icon name="right" size="md" /></span>
        </button>
      </div>

      <div className="af-remote-nav-row">
        <button type="button" className="af-button af-secondary af-control-compact" onClick={() => void sendCmd('back', {}, 'Back')}>
          <Icon name="left" size="sm" />
          <span>Back</span>
        </button>
        <button type="button" className="af-button af-secondary af-control-compact" onClick={() => void sendCmd('home', {}, 'Home')}>
          <Icon name="home" size="sm" />
          <span>Home</span>
        </button>
        <button type="button" className="af-button af-secondary af-control-compact" aria-label="Scroll TV up" data-allow-rapid-click="" onClick={() => void sendCmd('scroll', { action: 'up' })}>
          Pg ↑
        </button>
        <button type="button" className="af-button af-secondary af-control-compact" aria-label="Scroll TV down" data-allow-rapid-click="" onClick={() => void sendCmd('scroll', { action: 'down' })}>
          Pg ↓
        </button>
      </div>
    </section>
  );

  return (
    <div className={`af-wrap af-directory af-remote-page ${connectedCode ? 'is-connected' : ''}`.trim()}>
      <PageHeading title="Phone Remote">
        Control Afterframe on your TV, jump straight to sections, or launch titles from your phone.
      </PageHeading>

      {!connectedCode ? (
        <form className="af-remote-connect" onSubmit={handleConnect}>
          <div className="af-remote-connect-copy">
            <h2>Enter TV pairing code</h2>
            <p className="af-meta">
              Open <a className="af-text-link" href={webHref('tv-remote')}>TV &amp; Remote</a> on your TV screen and generate a 6-character pairing code.
            </p>
          </div>
          <label className="af-pick-field">
            <span>6-character TV pairing code</span>
            <input
              className="af-input af-party-code-input af-remote-code-input"
              maxLength={6}
              placeholder="ABCDEF"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              enterKeyHint="go"
              value={codeInput}
              onChange={e => setCodeInput(e.target.value.toUpperCase())}
            />
          </label>
          <button type="submit" className="af-button af-primary">Connect to TV</button>
          {error && <p className="af-meta" role="alert">{error}</p>}
        </form>
      ) : (
        <div className="af-remote-shell">
          <section className="af-remote-screen-card" aria-live="polite" aria-label="Live TV status">
            <div className="af-remote-screen-top">
              <span className="af-remote-conn">
                <span className="af-remote-dot" aria-hidden="true" />
                <span>TV <strong className="af-tabular">{connectedCode}</strong></span>
              </span>
              {sending && <span className="af-meta">{sending}</span>}
              <button type="button" className="af-text-link" onClick={() => {
                setConnectedCode('');
                setRemoteToken('');
                setPairInfo(null);
                setError('');
              }}>Disconnect</button>
            </div>
            <div className="af-remote-screen-body">
              <div className="af-remote-screen-row">
                <span className="af-meta">On TV</span>
                <strong>{now?.title || 'Afterframe TV'}</strong>
              </div>
              <div className="af-remote-screen-row is-focus">
                <span className="af-meta">{now?.focusedKind || 'Selected'}</span>
                <strong>
                  {now?.focusedLabel
                    ? now.focusedLabel
                    : (isPlaying ? (now?.paused ? 'Video paused' : 'Video playing') : 'Tap any arrow to highlight an item on TV')}
                </strong>
              </div>
            </div>
          </section>

          {error && <p className="af-meta" role="alert">{error}</p>}

          <fieldset className="af-filters" aria-label="Remote sections">
            <button type="button" aria-pressed={tab === 'remote'} onClick={() => setTab('remote')}>Remote</button>
            <button type="button" aria-pressed={tab === 'send'} onClick={() => setTab('send')}>Send to TV</button>
            <button type="button" aria-pressed={tab === 'companion'} onClick={() => setTab('companion')}>Now on TV</button>
          </fieldset>

          {tab === 'remote' && (
            <div className="af-remote-deck">
              <div className="af-remote-jumps" role="group" aria-label="Jump to section on TV">
                {quickDestinations.map(([label, route]) => (
                  <button
                    key={route}
                    type="button"
                    className="af-pacing-pill"
                    onClick={() => void sendCmd('navigate', { href: webHref(route) }, `Opening ${label}`)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {isPlaying ? (
                <>
                  {playbackDeck}
                  {dpadDeck}
                </>
              ) : (
                <>
                  {screenPickerDeck}
                  {dpadDeck}
                  {playbackDeck}
                </>
              )}
            </div>
          )}

          {tab === 'send' && (
            <div className="af-remote-search">
              <form className="af-party-chat-form" onSubmit={e => void handleSearch(e)}>
                <input
                  className="af-input"
                  type="search"
                  enterKeyHint="search"
                  placeholder="Search titles to open on TV"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                />
                <button type="submit" className="af-button af-primary af-control-compact" disabled={searching}>
                  {searching ? '…' : 'Search'}
                </button>
              </form>

              {results.length > 0 ? (
                <ul className="af-lineup-list">
                  {results.map(item => (
                    <li key={item.key} className="af-lineup-row">
                      <div className="af-lineup-thumb">
                        <Artwork src={item.poster} alt={item.title} fallback={<Icon name="film" />} />
                      </div>
                      <div className="af-lineup-row-copy">
                        <strong>{item.title}</strong>
                        <span className="af-meta">{item.year || item.type}</span>
                        <button
                          type="button"
                          className="af-button af-secondary af-control-compact"
                          onClick={() => void sendCmd('navigate', { href: cleanRemoteHref(titleHref(item)) }, `Opening ${item.title}`)}
                        >
                          Open on TV
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : quickLibraryItems.length > 0 ? (
                <div className="af-remote-quick-lib">
                  <p className="af-meta">Quick launch from your Library</p>
                  <ul className="af-lineup-list">
                    {quickLibraryItems.map(item => (
                      <li key={item.key} className="af-lineup-row">
                        <div className="af-lineup-thumb">
                          <Artwork src={item.poster} alt={item.title} fallback={<Icon name="film" />} />
                        </div>
                        <div className="af-lineup-row-copy">
                          <strong>{item.title}</strong>
                          <span className="af-meta">{item.subtitle}</span>
                          <div className="af-actions">
                            {item.watchHref && (
                              <button
                                type="button"
                                className="af-button af-primary af-control-compact"
                                onClick={() => void sendCmd('navigate', { href: item.watchHref }, `Playing ${item.title}`)}
                              >
                                Play on TV
                              </button>
                            )}
                            <button
                              type="button"
                              className="af-button af-secondary af-control-compact"
                              onClick={() => void sendCmd('navigate', { href: item.openHref }, `Opening ${item.title}`)}
                            >
                              Open
                            </button>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="af-meta">Search any movie, TV show, or anime above to launch it directly on your TV.</p>
              )}
            </div>
          )}

          {tab === 'companion' && (
            <section className="af-couch-card">
              <h2>Now on TV</h2>
              <p><strong>{now?.title || 'Afterframe TV'}</strong></p>
              {isSafeInternalPath(now?.path) && (
                <a className="af-button af-secondary af-control-compact" href={now.path}>
                  Open title &amp; cast on phone
                </a>
              )}
              {activeNote && (
                <div className="af-note-card is-compact">
                  <strong>Your note</strong>
                  <p className="af-note-body">{activeNote.text}</p>
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
