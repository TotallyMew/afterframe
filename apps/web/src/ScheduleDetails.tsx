import { ModalToastHost } from './Toast';
import { regularSeriesCounts } from '@afterframe/shared/library';
import { useEffect, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Artwork, Icon, Loading, SaveButton } from './components';
import { episodeKey, normalizeTitle, playerHref, request, type Details, type Episode, type Title } from './catalog';
import type { AiringEntry } from './airing';
import { isWatchedKey, type LibraryControls } from './library';

export function ScheduleDetails({ entry, type, controls, href, returnFocus, onClose }: Readonly<{
  entry: AiringEntry; type: 'anime' | 'tv'; controls?: LibraryControls; href: string; returnFocus?: HTMLElement | null; onClose: () => void;
}>) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const [item, setItem] = useState<Title>();
  const [episode, setEpisode] = useState<Episode>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [marking, setMarking] = useState(false);
  const [marked, setMarked] = useState(false);
  useEffect(() => {
    const task = new AbortController();
    const load = async () => {
      const data = await request<Details>(`/api/${entry.catalog}`, { signal: task.signal });
      if (task.signal.aborted) return;
      setItem({ ...normalizeTitle(data, 'tv'), totalEpisodes: regularSeriesCounts(data).episodes });
      const season = entry.catalogSeason || 1;
      if (!entry.episode || entry.airingAt * 1000 > Date.now()
        || (!entry.timeKnown && new Date(entry.airingAt * 1000).toDateString() === new Date().toDateString())) return;
      const result = await request<{ episodes: Episode[] }>(`/api/${entry.catalog}/season/${season}`, { signal: task.signal });
      const candidate = result.episodes?.find(ep => ep.episode_number === entry.episode && ep.season_number === season);
      if (!candidate?.air_date || candidate.air_date > new Date().toISOString().slice(0, 10)) return;
      if (type === 'anime') {
        const source = await request<{ source?: { id: number; idType: string; episode: number } }>(`/api/anime/${entry.catalog}?s=${season}&e=${entry.episode}`, { signal: task.signal });
        if (source.source?.idType !== 'anilist' || source.source.id !== entry.anilistId || source.source.episode !== entry.episode) return;
      }
      if (!task.signal.aborted) setEpisode(candidate);
    };
    load().catch(cause => { if (!task.signal.aborted) setError(cause.message); });
    return () => task.abort();
  }, [entry, type, attempt]);
  const key = item && episode ? episodeKey(item, episode) : '';
  const watched = marked || Boolean(key && isWatchedKey(controls?.library.watched, key));
  async function markWatched() {
    if (!item || !episode || !controls || marking) return;
    setMarking(true);
    try {
      if (await controls.markEpisodesWatched(item, [episodeKey(item, episode).slice(item.key.length + 1)])) setMarked(true);
      else setError('Could not mark this episode watched. Please try again.');
    } finally { setMarking(false); }
  }
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
    <Dialog.Backdrop className="af-scrim" />
    <Dialog.Popup className="af-modal af-schedule-detail-modal" initialFocus={closeButton} finalFocus={() => returnFocus?.isConnected ? returnFocus : document.getElementById('main')}>
    <header className="af-section-head"><Dialog.Title>{entry.title}</Dialog.Title><Dialog.Close ref={closeButton} className="af-icon-button" aria-label="Close episode details"><Icon name="close" /></Dialog.Close></header>
    <Dialog.Description className="af-meta">
      {entry.season ? `Season ${entry.season} · ` : ''}Episode {entry.episode} · {entry.timeKnown
        ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(entry.airingAt * 1000))
        : `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(entry.airingAt * 1000))} · Time TBA`}
    </Dialog.Description>
    {!item && !error && <Loading shape="rows" label="Loading title details…" />}
    {item && <div className="af-schedule-detail-copy">
      {item.poster && <Artwork src={item.poster} width={90} height={135} loading="lazy" />}
      <p>{episode?.overview || item.description || 'No synopsis is available for this title.'}</p>
    </div>}
    {error && <p role="alert">{error} <button className="af-text-link" type="button" onClick={() => { setError(''); setAttempt(value => value + 1); }}>Retry</button></p>}
    <div className="af-actions">
      {item && controls && <SaveButton item={item} controls={controls} />}
      {item && episode && controls && <button type="button" className="af-button af-secondary" disabled={watched || marking || !controls.ready} aria-busy={marking} onClick={() => void markWatched()}>{watched ? 'Watched' : marking ? 'Saving…' : 'Mark watched'}</button>}
      {episode && <a className="af-button af-primary" href={playerHref(`${entry.catalog}/s${episode.season_number}e${episode.episode_number}`)} onClick={onClose}>Play episode</a>}
      <a className="af-button af-secondary" href={href} onClick={onClose}>Full title details</a>
    </div>
    {!episode && <p className="af-meta">Open full title details to check episode availability and tracking.</p>}
      <ModalToastHost />
    </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
