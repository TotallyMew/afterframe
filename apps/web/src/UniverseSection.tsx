import { useEffect, useState } from 'react';
import {
  normalizeTitles, request, searchHref, titleHref, webHref,
  type MediaType, type RawTitle, type Title,
} from './catalog';
import { Artwork, Icon } from './components';
import { effectiveWatchStatus, watchStatuses, type LibraryControls } from './library';

interface CollectionData {
  id: number;
  name: string;
  overview?: string;
  parts: RawTitle[];
}

interface WatchOrderItem {
  id: number;
  malId?: number | null;
  relationType: string;
  title: string;
  format?: string;
  year?: number;
  episodes?: number;
  status?: string;
  cover?: string;
  siteUrl?: string;
}

interface MangaHandoffData {
  anilistId: number;
  malId?: number | null;
  comicId?: string | null;
  title: string;
  format?: string;
  status?: string;
  chapters?: number;
  volumes?: number;
  cover?: string;
  relationType: string;
  estimatedChapter?: number | null;
}

interface AdaptationItem {
  id: number;
  kind: string;
  relationType: string;
  title: string;
  year?: number;
  cover?: string;
  siteUrl?: string;
}

export interface UniverseData {
  collection: CollectionData | null;
  watchOrder: WatchOrderItem[];
  mangaHandoff: MangaHandoffData | null;
  adaptations: AdaptationItem[];
}

const relationLabels: Record<string, string> = {
  PREQUEL: 'Prequel',
  PARENT: 'Parent story',
  SEQUEL: 'Sequel',
  SIDE_STORY: 'Side story',
  SPIN_OFF: 'Spin-off',
  ALTERNATIVE: 'Alternative',
  SUMMARY: 'Summary',
  SOURCE: 'Source',
  ADAPTATION: 'Adaptation',
};

function formatRelation(relation: string): string {
  return relationLabels[relation] || relation.replace(/_/g, ' ').toLowerCase();
}

export function UniverseSection({
  type,
  id,
  currentTitle,
  controls,
}: Readonly<{
  type: MediaType;
  id: number;
  currentTitle: Title;
  controls: LibraryControls;
}>) {
  const [data, setData] = useState<UniverseData | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    request<UniverseData>(`/api/title/${type}/${id}/universe`, { signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch(() => { /* Universe relations are optional enrichment. */ });
    return () => controller.abort();
  }, [type, id]);

  if (!data) return null;
  const collectionPartsRaw = Array.isArray(data.collection?.parts) ? data.collection.parts : [];
  const watchOrder = Array.isArray(data.watchOrder) ? data.watchOrder : [];
  const adaptations = Array.isArray(data.adaptations) ? data.adaptations : [];
  const hasCollection = Boolean(data.collection && collectionPartsRaw.length > 1);
  const hasWatchOrder = watchOrder.length > 0;
  const hasHandoff = Boolean(data.mangaHandoff);
  const hasAdaptations = adaptations.length > 0;
  if (!hasCollection && !hasWatchOrder && !hasHandoff && !hasAdaptations) return null;

  const { library } = controls;
  const collectionParts = hasCollection ? normalizeTitles(collectionPartsRaw) : [];
  const collectionWatched = collectionParts.filter(part => {
    const saved = library.saved[part.key];
    return Boolean(library.watched[part.key] || (saved && effectiveWatchStatus(saved, library) === 'completed'));
  }).length;

  return (
    <div className="af-universe-stack">
      {hasHandoff && data.mangaHandoff && (
        <section className="af-section af-handoff-card" aria-labelledby="manga-handoff-heading">
          <div className="af-handoff-media">
            <Artwork
              src={data.mangaHandoff.cover}
              alt={data.mangaHandoff.title}
              fallback={<Icon name="book" size="lg" />}
            />
          </div>
          <div className="af-handoff-copy">
            <span className="af-entity-kicker">Continue in the Manga</span>
            <h2 id="manga-handoff-heading">{data.mangaHandoff.title}</h2>
            <p className="af-meta">
              {[
                data.mangaHandoff.relationType === 'SOURCE' ? 'Original manga source' : 'Manga adaptation',
                data.mangaHandoff.chapters ? `${data.mangaHandoff.chapters} chapters` : '',
                data.mangaHandoff.volumes ? `${data.mangaHandoff.volumes} volumes` : '',
                data.mangaHandoff.estimatedChapter ? `Approx. handoff around Ch. ${data.mangaHandoff.estimatedChapter}` : '',
              ].filter(Boolean).join(' · ')}
            </p>
            <div className="af-actions">
              <a
                className="af-button af-primary af-control-compact"
                href={data.mangaHandoff.comicId
                  ? webHref(`comic/${data.mangaHandoff.comicId}`)
                  : webHref(`comics?q=${encodeURIComponent(data.mangaHandoff.title)}`)}
              >
                <Icon name="book" size="sm" />
                <span>{data.mangaHandoff.comicId ? 'Open manga in Afterframe' : 'Find in Manga catalog'}</span>
              </a>
            </div>
          </div>
        </section>
      )}

      {hasCollection && data.collection && (
        <section className="af-section af-collection-section" aria-labelledby="collection-heading">
          <header className="af-section-head">
            <div>
              <h2 id="collection-heading">{data.collection.name}</h2>
              <p className="af-meta">
                {collectionWatched} of {collectionParts.length} watched in this collection
              </p>
            </div>
            <div className="af-collection-progress" aria-label={`Collection progress: ${collectionWatched} of ${collectionParts.length}`}>
              <progress className="af-progress" value={collectionWatched} max={collectionParts.length} />
            </div>
          </header>
          <ol className="af-collection-strip">
            {collectionParts.map((part, idx) => {
              const isCurrent = part.key === currentTitle.key;
              const saved = library.saved[part.key];
              const status = saved ? effectiveWatchStatus(saved, library) : (library.watched[part.key] ? 'completed' : null);
              return (
                <li key={part.key} className={`af-collection-part ${isCurrent ? 'is-current' : ''}`}>
                  <a href={titleHref(part)} aria-current={isCurrent ? 'page' : undefined}>
                    <span className="af-collection-index">#{idx + 1}</span>
                    <div className="af-collection-poster">
                      <Artwork src={part.poster} loading="lazy" fallback={<span className="af-placeholder">{part.title}</span>} />
                    </div>
                    <strong title={part.title}>{part.title}</strong>
                    <span className="af-meta">
                      {[part.year, status ? watchStatuses[status] : ''].filter(Boolean).join(' · ')}
                    </span>
                  </a>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {hasWatchOrder && (
        <section className="af-section af-franchise-section" aria-labelledby="watch-order-heading">
          <header className="af-section-head">
            <div>
              <h2 id="watch-order-heading">Franchise &amp; watch order</h2>
              <p className="af-meta">Connected seasons, prequels, sequels, and films</p>
            </div>
          </header>
          <ul className="af-relation-grid">
            {watchOrder.map(entry => (
              <li key={`${entry.relationType}-${entry.id}`} className="af-relation-card">
                <a href={searchHref(entry.title, { type: 'anime' })}>
                  <div className="af-relation-cover">
                    <Artwork src={entry.cover} loading="lazy" fallback={<Icon name="film" />} />
                  </div>
                  <div className="af-relation-copy">
                    <span className="af-relation-tag">{formatRelation(entry.relationType)}</span>
                    <strong title={entry.title}>{entry.title}</strong>
                    <span className="af-meta">
                      {[entry.format, entry.year, entry.episodes ? `${entry.episodes} ep` : ''].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      {hasAdaptations && (
        <section className="af-section af-adaptations-section" aria-labelledby="adaptations-heading">
          <header className="af-section-head">
            <h2 id="adaptations-heading">Adaptations &amp; universe links</h2>
          </header>
          <div className="af-studio-chips">
            {adaptations.map(entry => {
              const isManga = entry.kind === 'Manga';
              const href = isManga
                ? webHref(`comics?q=${encodeURIComponent(entry.title)}`)
                : searchHref(entry.title);
              return (
                <a key={`${entry.kind}-${entry.id}`} className="af-studio-chip" href={href}>
                  <Icon name={isManga ? 'book' : 'film'} size="sm" />
                  <span>{entry.title}</span>
                  <small className="af-meta">({entry.kind})</small>
                </a>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
