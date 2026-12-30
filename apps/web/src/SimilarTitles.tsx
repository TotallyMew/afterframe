import { useEffect, useMemo, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { compareRecommendations, recommendationBatchSize, videoKindLabel, type ScoredRecommendation } from '@afterframe/shared/discover';
import { normalizeTitle, request, RequestError, titleHref, type RawTitle, type Title } from './catalog';
import { Artwork, Icon, MediaCard, Shelf, tmdbImageSize } from './components';
import { savedRating, type LibraryControls, type SavedTitle } from './library';
import { AfSelect } from './UiControls';

type Candidate = ScoredRecommendation<RawTitle>;
type Batch = { mode?: string; candidates: Candidate[]; failed: number };

async function fetchBatch(seeds: Title[], signal: AbortSignal, onPause: () => void): Promise<Batch> {
  const options = {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ batch: true, seeds: seeds.map(({ type, id }) => ({ type, id })) }),
  };
  const path = '/api/recommendations/seed';
  try {
    return await request<Batch>(path, options);
  } catch (error) {
    if (!(error instanceof RequestError && error.status === 429 && error.retryAfterSeconds)) throw error;
    signal.throwIfAborted();
    onPause();
    const delay = (error.retryAfterSeconds + 1) * 1000;
    await new Promise<void>((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, delay);
      signal.addEventListener('abort', cancel, { once: true });
    });
    return request<Batch>(path, options);
  }
}

async function findMatches(picks: Title[], excluded: Set<string>, signal: AbortSignal, progress: (text: string) => void) {
  const scores = new Map<string, Candidate>();
  let failed = 0;
  for (let i = 0; i < picks.length; i += recommendationBatchSize) {
    const status = picks.length > recommendationBatchSize ? `Checked ${i} of ${picks.length} titles…` : 'Finding recommendations…';
    progress(status);
    const batch = await fetchBatch(picks.slice(i, i + recommendationBatchSize), signal, () => progress(`${status} Resuming shortly.`));
    signal.throwIfAborted();
    if (batch.mode === 'unavailable') throw new Error('Connect the catalog to get recommendations.');
    if (!Array.isArray(batch.candidates)) throw new Error('Couldn’t load recommendations. Refresh the page and try again.');
    failed += batch.failed;
    for (const candidate of batch.candidates) {
      const key = `${candidate.item.media_type}-${candidate.item.id}`;
      if (excluded.has(key)) continue;
      const previous = scores.get(key);
      if (previous) {
        previous.hits += candidate.hits;
        previous.score += candidate.score;
        if (candidate.sources) (previous.sources ??= []).push(...candidate.sources);
      } else scores.set(key, candidate);
    }
  }
  if (failed === picks.length) throw new Error('Couldn’t check your picks. Try again.');
  const selected = new Map(picks.map(pick => [`${pick.type}-${pick.id}`, pick]));
  const items = [...scores.values()].sort(compareRecommendations).slice(0, 20).map(({ item, sources = [] }) => {
    const matches = sources.sort((a, b) => a.rank - b.rank)
      .map(source => selected.get(source.key)).filter((pick): pick is Title => Boolean(pick));
    return { item: normalizeTitle(item), matches };
  });
  return { items, failed };
}

function Cover({ item }: Readonly<{ item: Title }>) {
  return <span className="af-similar-cover" aria-hidden="true">
    <Artwork src={tmdbImageSize(item.poster, 'w92')} loading="lazy" fallback={<Icon name="film" size="sm" />} />
  </span>;
}

function MatchReason({ item, matches }: Readonly<{ item: Title; matches: Title[] }>) {
  const [first] = matches;
  if (!first) return null;
  const more = matches.length > 1 ? ` +${matches.length - 1} more` : '';
  return <Popover.Root>
    <Popover.Trigger className="af-match-reason" aria-label={`Similar to ${first.title}${more}. Why ${item.title}?`}>
      <span>Similar to{more && <span>{more}</span>}</span>
      <span><b>{first.title}</b><Icon name="right" size="xs" /></span>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="af-popover-positioner" side="top" align="start" sideOffset={8} collisionPadding={12}>
        <Popover.Popup className="af-popover-popup af-match-popup">
          <div className="af-popover-head">
            <Popover.Title className="af-popover-title">Why {item.title}?</Popover.Title>
            <Popover.Close className="af-text-link af-popover-done">Done</Popover.Close>
          </div>
          <Popover.Description className="af-meta">Similar to {matches.length === 1 ? 'this pick' : 'these picks'} from your library</Popover.Description>
          <ul>{matches.map(pick => <li key={pick.key}>
            <a href={titleHref(pick)}>
              <Cover item={pick} />
              <span>{pick.title}<small>{[videoKindLabel(pick), pick.year].filter(Boolean).join(' · ')}</small></span>
            </a>
          </li>)}</ul>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

const pageSize = 48;

export function SimilarTitles({ controls }: Readonly<{ controls: LibraryControls }>) {
  const { saved, ratings, folders } = controls.library;
  const videos = useMemo(() => Object.values(saved)
    .filter((item): item is SavedTitle & Title => item.type !== 'comic' && Number.isSafeInteger(item.id) && item.id > 0)
    .sort((a, b) => savedRating(ratings[b.key]) - savedRating(ratings[a.key]) || b.added - a.added), [saved, ratings]);
  const byKey = useMemo(() => new Map(videos.map(item => [item.key, item])), [videos]);
  const availableFolders = useMemo(() => Object.values(folders ?? {})
    .map(folder => ({ ...folder, items: folder.items.filter(key => byKey.has(key)) }))
    .filter(folder => folder.items.length), [folders, byKey]);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const [selected, setSelected] = useState(new Set<string>());
  const [result, setResult] = useState<Awaited<ReturnType<typeof findMatches>> & { label: string }>();
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const task = useRef<AbortController | null>(null);
  const panel = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => () => task.current?.abort(), []);

  if (!videos.length) return null;
  const picks = Array.from(selected, key => byKey.get(key)).filter((item): item is SavedTitle & Title => Boolean(item));
  const preview = (picks.length ? picks : videos).slice(0, 3);
  const term = query.trim().toLowerCase();
  const matches = term ? videos.filter(item => item.title.toLowerCase().includes(term)) : videos;
  const count = `${picks.length} selected`;

  function updatePicks(next: Set<string>) {
    task.current?.abort();
    setProgress('');
    setResult(undefined);
    setError('');
    setSelected(next);
  }

  function toggleTitle(key: string) {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    updatePicks(next);
  }

  async function run() {
    const controller = new AbortController();
    task.current = controller;
    setError('');
    setResult(undefined);
    try {
      const excluded = new Set(videos.map(item => `${item.type}-${item.id}`));
      const response = await findMatches(picks, excluded, controller.signal, setProgress);
      if (controller.signal.aborted) return;
      const label = picks.length === 1 ? `Similar to ${picks[0].title}` : `Based on your ${picks.length} picks`;
      setResult({ ...response, label });
      if (response.items.length) {
        setExpanded(false);
        if (panel.current?.contains(document.activeElement)) toggle.current?.focus();
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Couldn’t find recommendations. Try again.');
    } finally {
      if (!controller.signal.aborted) setProgress('');
    }
  }

  return <>
    <section ref={panel} className="af-similar" aria-labelledby="similar-heading">
      <h2 id="similar-heading">
        <button type="button" className="af-similar-toggle" ref={toggle} aria-expanded={expanded}
          aria-controls="similar-picker" onClick={() => setExpanded(!expanded)}>
          <span className="af-similar-stack">{preview.map(item => <Cover key={item.key} item={item} />)}</span>
          <span>Find something similar
            <span className="af-similar-hint">{!expanded && picks.length ? `${count} · Edit picks` : 'Pick titles you love from your library to find your next watch.'}</span>
          </span>
          <Icon name="right" />
        </button>
      </h2>
      <div id="similar-picker" hidden={!expanded}>
        {expanded && <div className="af-similar-picker">
          <div className="af-similar-tools">
            <label className="af-search-field">
              <Icon name="search" />
              <input ref={search} type="search" aria-label="Search your library" placeholder="Search your library"
                value={query} onChange={event => { setQuery(event.target.value); setLimit(pageSize); }} />
            </label>
            {!!availableFolders.length && <AfSelect ariaLabel="Add from folder" value="" options={[
              { value: '', label: 'Add from folder', decoration: <Icon name="folder" size="sm" /> },
              ...availableFolders.map(folder => ({ value: folder.id, label: `${folder.name} (${folder.items.length})` })),
            ]} onChange={id => {
              const folder = availableFolders.find(entry => entry.id === id);
              if (folder) updatePicks(new Set([...selected, ...folder.items]));
            }} />}
          </div>
          <div className="af-similar-list" role="group" aria-label="Library titles" key={term}>
            {matches.slice(0, limit).map(item => <button key={item.key} type="button" title={item.title}
              aria-pressed={selected.has(item.key)} className="af-similar-title" onClick={() => toggleTitle(item.key)}>
              <Cover item={item} />
              <span><strong>{item.title}</strong><small>{[videoKindLabel(item), item.year].filter(Boolean).join(' · ')}</small></span>
              <Icon name={selected.has(item.key) ? 'check' : 'plus'} size="sm" />
            </button>)}
            {matches.length > limit && <button className="af-text-link" type="button" onClick={() => setLimit(limit + pageSize)}>Show more titles</button>}
            {!matches.length && <p className="af-meta">No matching titles in your library. Try another name.</p>}
          </div>
          <div className="af-similar-footer">
            <span className="af-similar-count" aria-live="polite">{count}</span>
            {!!picks.length && <button type="button" className="af-text-link" onClick={() => { updatePicks(new Set()); search.current?.focus(); }}>Clear all</button>}
            <div className="af-similar-picks">
              {picks.slice().reverse().map(item => <button key={item.key} type="button" aria-label={`Remove ${item.title}`} title={`Remove ${item.title}`}
                onClick={({ currentTarget }) => {
                  const next = currentTarget.nextElementSibling ?? currentTarget.previousElementSibling;
                  if (next instanceof HTMLButtonElement) next.focus();
                  else search.current?.focus();
                  toggleTitle(item.key);
                }}>
                <Cover item={item} /><Icon name="close" size="xs" />
              </button>)}
            </div>
            {progress ? <button type="button" className="af-button af-secondary" onClick={() => updatePicks(selected)}>Cancel</button>
              : <button type="button" className="af-button af-primary" disabled={!picks.length} onClick={() => void run()}>Find recommendations</button>}
          </div>
        </div>}
      </div>
      {progress && <p role="status" className="af-meta">{progress}</p>}
      {error && <p role="alert" className="af-meta">{error}</p>}
      {!!result?.failed && <p role="status" className="af-meta">Couldn’t check {result.failed} of your picks. Try again for the full selection.</p>}
      {result && !result.items.length && <p role="status" className="af-meta">No new matches outside your library. Try different titles.</p>}
    </section>
    {!!result?.items.length && <Shelf title={result.label} className="af-similar-results">
      {result.items.map(({ item, matches }) => <MediaCard item={item} controls={controls} key={item.key}>
        <MatchReason item={item} matches={matches} />
      </MediaCard>)}
    </Shelf>}
  </>;
}
