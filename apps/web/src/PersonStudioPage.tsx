import { matchesVideoCategory } from '@afterframe/shared/discover';
import { useEffect, useMemo, useState } from 'react';
import {
  formatDate, imagePath, normalizeTitles, previousBrowse, request, webHref,
  type RawTitle, type Title,
} from './catalog';
import { Artwork, Icon, Loading, MediaCard } from './components';
import { EmptyState } from './EmptyState';
import { effectiveWatchStatus, savedRating, watchStatuses, type Library, type LibraryControls } from './library';

interface PersonCreditRaw extends RawTitle {
  role?: string;
}

interface PersonDetails {
  id: number;
  name: string;
  biography: string;
  birthday?: string;
  deathday?: string;
  place_of_birth?: string;
  known_for_department?: string;
  profile_path?: string | null;
  cast: PersonCreditRaw[];
  crew: PersonCreditRaw[];
}

interface StudioDetails {
  id: number;
  name: string;
  description: string;
  headquarters?: string;
  origin_country?: string;
  logo_path?: string | null;
  results: RawTitle[];
  nextPage?: number | null;
}

interface CreditEntry {
  title: Title;
  role?: string;
  department: 'cast' | 'crew';
}

function personInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const lastPart = parts.at(-1)!;
  return (parts.length === 1 ? parts[0].slice(0, 2) : `${parts[0][0]}${lastPart[0]}`).toUpperCase();
}

export function computeLibraryAffinity(titles: readonly Title[], library: Library): {
  inLibrary: number;
  completed: number;
  ratedCount: number;
  meanScore: number | null;
} {
  const seen = new Set<string>();
  let inLibrary = 0;
  let completed = 0;
  let scoreSum = 0;
  let ratedCount = 0;

  for (const title of titles) {
    if (seen.has(title.key)) continue;
    seen.add(title.key);
    const saved = library.saved[title.key];
    const watched = Boolean(library.watched[title.key]);
    const score = savedRating(library.ratings[title.key]);
    if (saved || watched || score > 0) {
      inLibrary++;
      const status = saved ? effectiveWatchStatus(saved, library) : (watched ? 'completed' : 'planned');
      if (status === 'completed') completed++;
    }
    if (score > 0) {
      scoreSum += score;
      ratedCount++;
    }
  }

  return {
    inLibrary,
    completed,
    ratedCount,
    meanScore: ratedCount > 0 ? Math.round((scoreSum / ratedCount) * 10) / 10 : null,
  };
}

function cardLibraryContext(title: Title, role: string | undefined, library: Library): string | undefined {
  const saved = library.saved[title.key];
  const score = savedRating(library.ratings[title.key]);
  const parts: string[] = [];
  if (saved) {
    const status = effectiveWatchStatus(saved, library);
    parts.push(watchStatuses[status]);
  }
  if (score > 0) parts.push(`★ ${score}/10`);
  if (role) parts.push(role);
  return parts.length ? parts.join(' · ') : undefined;
}

function AffinityBanner({ titles, library }: Readonly<{ titles: readonly Title[]; library: Library }>) {
  const affinity = useMemo(() => computeLibraryAffinity(titles, library), [titles, library]);
  if (!affinity.inLibrary) return null;
  return (
    <div className="af-affinity-bar" role="status" aria-label="Your library history">
      <span><strong>{affinity.inLibrary}</strong> in your Library</span>
      {affinity.completed > 0 && <span><strong>{affinity.completed}</strong> completed</span>}
      {affinity.meanScore !== null && <span>Your avg: <strong>{affinity.meanScore.toFixed(1)}/10</strong></span>}
    </div>
  );
}

export function PersonPage({ id, controls }: Readonly<{ id: number; controls: LibraryControls }>) {
  const [person, setPerson] = useState<PersonDetails>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [bioExpanded, setBioExpanded] = useState(false);
  const [filter, setFilter] = useState<'all' | 'cast' | 'crew' | 'movie' | 'tv' | 'anime'>('all');
  const [libraryOnly, setLibraryOnly] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    request<PersonDetails>(`/api/person/${id}`, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setPerson(data);
        document.title = `${data.name} · Afterframe`;
      })
      .catch(error_ => { if (!controller.signal.aborted) setError(error_.message); });
    return () => controller.abort();
  }, [id, attempt]);

  const credits = useMemo<CreditEntry[]>(() => {
    if (!person) return [];
    const castTitles = normalizeTitles(person.cast);
    const crewTitles = normalizeTitles(person.crew);
    const list: CreditEntry[] = [];
    castTitles.forEach((title, idx) => {
      list.push({ title, role: person.cast[idx]?.role, department: 'cast' });
    });
    crewTitles.forEach((title, idx) => {
      list.push({ title, role: person.crew[idx]?.role, department: 'crew' });
    });
    return list;
  }, [person]);

  const uniqueTitles = useMemo(() => {
    const seen = new Set<string>();
    const out: Title[] = [];
    for (const entry of credits) {
      if (!seen.has(entry.title.key)) {
        seen.add(entry.title.key);
        out.push(entry.title);
      }
    }
    return out;
  }, [credits]);

  const visibleCredits = useMemo(() => {
    const seen = new Set<string>();
    return credits.filter(entry => {
      if (filter === 'cast' && entry.department !== 'cast') return false;
      if (filter === 'crew' && entry.department !== 'crew') return false;
      if ((filter === 'movie' || filter === 'tv' || filter === 'anime') && !matchesVideoCategory(entry.title, filter)) return false;
      if (libraryOnly) {
        const inLib = Boolean(controls.library.saved[entry.title.key] || controls.library.watched[entry.title.key] || controls.library.ratings[entry.title.key]);
        if (!inLib) return false;
      }
      if (seen.has(entry.title.key)) return false;
      seen.add(entry.title.key);
      return true;
    });
  }, [credits, filter, libraryOnly, controls.library]);

  if (!person) {
    return (
      <div className="af-wrap af-directory">
        <a className="af-text-link af-back" href={previousBrowse('movies')}><Icon name="left" /> Back to browse</a>
        {error ? (
          <div className="af-state" role="alert">
            <h1>Person unavailable</h1>
            <p>{error}</p>
            <button type="button" className="af-text-link" onClick={() => { setError(''); setAttempt(v => v + 1); }}>Retry</button>
          </div>
        ) : <Loading label="Loading filmography…" shape="hero" />}
      </div>
    );
  }

  const photo = imagePath(person.profile_path, 'w342');
  const lifeDates = [
    person.known_for_department || '',
    person.birthday ? `Born ${formatDate(person.birthday)}` : '',
    person.deathday ? `Died ${formatDate(person.deathday)}` : '',
    person.place_of_birth || '',
  ].filter(Boolean).join(' · ');
  const bio = person.biography.trim();
  const longBio = bio.length > 340;

  return (
    <div className="af-wrap af-directory af-entity-page">
      <a className="af-text-link af-back" href={previousBrowse('movies')}><Icon name="left" /> Back</a>
      <header className="af-entity-hero">
        <div className="af-entity-avatar">
          <Artwork
            src={photo}
            alt={person.name}
            fallback={<span className="af-person-initials" aria-hidden="true">{personInitials(person.name)}</span>}
          />
        </div>
        <div className="af-entity-copy">
          <h1>{person.name}</h1>
          {lifeDates && <p className="af-meta">{lifeDates}</p>}
          <AffinityBanner titles={uniqueTitles} library={controls.library} />
          {bio && (
            <div className="af-entity-bio">
              <p>{longBio && !bioExpanded ? `${bio.slice(0, 340).trimEnd()}…` : bio}</p>
              {longBio && (
                <button type="button" className="af-text-link" onClick={() => setBioExpanded(v => !v)}>
                  {bioExpanded ? 'Show less' : 'Read full biography'}
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      <section className="af-section" aria-labelledby="filmography-heading">
        <div className="af-section-head">
          <h2 id="filmography-heading">Filmography ({visibleCredits.length})</h2>
        </div>
        <div className="af-entity-controls">
          <fieldset className="af-filters" aria-label="Filter filmography">
            {([
              ['all', 'All'],
              ['cast', `Acting (${person.cast.length})`],
              ['crew', `Crew (${person.crew.length})`],
              ['movie', 'Movies'],
              ['tv', 'TV Shows'],
              ['anime', 'Anime'],
            ] as const).map(([key, label]) => (
              <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
                {label}
              </button>
            ))}
          </fieldset>
          <button
            type="button"
            className={`af-button af-secondary af-control-compact ${libraryOnly ? 'is-active' : ''}`}
            aria-pressed={libraryOnly}
            onClick={() => setLibraryOnly(v => !v)}
          >
            <Icon name="bookmark" size="sm" />
            <span>In my library</span>
          </button>
        </div>

        {visibleCredits.length === 0 ? (
          <EmptyState
            compact
            icon="film"
            title="No matching credits"
            description="Try a different credit filter or turn off the Library-only filter."
            actions={
              <button type="button" className="af-button af-secondary af-control-compact" onClick={() => { setFilter('all'); setLibraryOnly(false); }}>
                Reset filters
              </button>
            }
          />
        ) : (
          <div className="af-poster-grid">
            {visibleCredits.map(entry => (
              <MediaCard
                key={`${entry.department}-${entry.title.key}`}
                item={entry.title}
                controls={controls}
                context={cardLibraryContext(entry.title, entry.role, controls.library)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function StudioPage({ id, controls }: Readonly<{ id: number; controls: LibraryControls }>) {
  const [studio, setStudio] = useState<StudioDetails>();
  const [titles, setTitles] = useState<Title[]>([]);
  const [nextPage, setNextPage] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState<'all' | 'movie' | 'tv' | 'anime'>('all');
  const [libraryOnly, setLibraryOnly] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    request<StudioDetails>(`/api/studio/${id}?page=1`, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setStudio(data);
        setTitles(normalizeTitles(data.results));
        setNextPage(data.nextPage ?? null);
        document.title = `${data.name} · Afterframe`;
      })
      .catch(error_ => { if (!controller.signal.aborted) setError(error_.message); });
    return () => controller.abort();
  }, [id, attempt]);

  async function loadMore() {
    if (!nextPage || loadingMore) return;
    setLoadingMore(true);
    try {
      const data = await request<StudioDetails>(`/api/studio/${id}?page=${nextPage}`);
      const incoming = normalizeTitles(data.results);
      setTitles(current => {
        const seen = new Set(current.map(t => t.key));
        return [...current, ...incoming.filter(t => !seen.has(t.key))];
      });
      setNextPage(data.nextPage ?? null);
    } catch {
      /* Keep existing results if a subsequent page fails. */
    } finally {
      setLoadingMore(false);
    }
  }

  const visibleTitles = useMemo(() => titles.filter(title => {
    if (filter !== 'all' && !matchesVideoCategory(title, filter)) return false;
    if (libraryOnly) {
      const inLib = Boolean(controls.library.saved[title.key] || controls.library.watched[title.key] || controls.library.ratings[title.key]);
      if (!inLib) return false;
    }
    return true;
  }), [titles, filter, libraryOnly, controls.library]);

  if (!studio) {
    return (
      <div className="af-wrap af-directory">
        <a className="af-text-link af-back" href={previousBrowse('movies')}><Icon name="left" /> Back to browse</a>
        {error ? (
          <div className="af-state" role="alert">
            <h1>Studio unavailable</h1>
            <p>{error}</p>
            <button type="button" className="af-text-link" onClick={() => { setError(''); setAttempt(v => v + 1); }}>Retry</button>
          </div>
        ) : <Loading label="Loading studio…" shape="hero" />}
      </div>
    );
  }

  const logo = imagePath(studio.logo_path, 'w300');
  const metaLine = ['Studio', studio.headquarters, studio.origin_country].filter(Boolean).join(' · ');

  return (
    <div className="af-wrap af-directory af-entity-page">
      <a className="af-text-link af-back" href={previousBrowse('movies')}><Icon name="left" /> Back</a>
      <header className="af-entity-hero af-studio-hero">
        <div className={`af-entity-logo ${logo ? 'has-logo' : ''}`}>
          <Artwork
            src={logo}
            alt={studio.name}
            fallback={<Icon name="building" size="lg" />}
          />
        </div>
        <div className="af-entity-copy">
          <h1>{studio.name}</h1>
          {metaLine && <p className="af-meta">{metaLine}</p>}
          <AffinityBanner titles={titles} library={controls.library} />
          {studio.description && <p className="af-entity-bio">{studio.description}</p>}
        </div>
      </header>

      <section className="af-section" aria-labelledby="studio-titles-heading">
        <div className="af-section-head">
          <h2 id="studio-titles-heading">Catalog ({visibleTitles.length})</h2>
        </div>
        <div className="af-entity-controls">
          <fieldset className="af-filters" aria-label="Filter studio catalog">
            {([
              ['all', 'All'],
              ['movie', 'Movies'],
              ['tv', 'TV Shows'],
              ['anime', 'Anime'],
            ] as const).map(([key, label]) => (
              <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
                {label}
              </button>
            ))}
          </fieldset>
          <button
            type="button"
            className={`af-button af-secondary af-control-compact ${libraryOnly ? 'is-active' : ''}`}
            aria-pressed={libraryOnly}
            onClick={() => setLibraryOnly(v => !v)}
          >
            <Icon name="bookmark" size="sm" />
            <span>In my library</span>
          </button>
        </div>

        {visibleTitles.length === 0 ? (
          <EmptyState
            compact
            icon="film"
            title="No matching titles"
            description="Try resetting the filters to see more releases from this studio."
            actions={
              <button type="button" className="af-button af-secondary af-control-compact" onClick={() => { setFilter('all'); setLibraryOnly(false); }}>
                Reset filters
              </button>
            }
          />
        ) : (
          <>
            <div className="af-poster-grid">
              {visibleTitles.map(title => (
                <MediaCard
                  key={title.key}
                  item={title}
                  controls={controls}
                  context={cardLibraryContext(title, undefined, controls.library)}
                />
              ))}
            </div>
            {nextPage && (
              <div className="af-more">
                <button type="button" className="af-button af-secondary" disabled={loadingMore} onClick={() => void loadMore()}>
                  {loadingMore ? 'Loading more…' : 'Load more titles'}
                </button>
              </div>
            )}
          </>
        )}
      </section>
      <p className="af-meta af-entity-footnote">
        Browse more in <a className="af-text-link" href={webHref('movies')}>Movies</a> or <a className="af-text-link" href={webHref('tv')}>TV Shows</a>.
      </p>
    </div>
  );
}
