import { useMemo, useState } from 'react';
import { comicCover, playHref, resumeHref, titleHref, webHref, type Comic, type Title } from './catalog';
import { readerHref } from './ComicCard';
import { Artwork, Icon } from './components';
import { effectiveWatchStatus, progressPercent, resumeEntries, type Library, type LibraryControls, type Progress } from './library';
import { isAnnouncementNotification, isComicNotification, notificationMessage } from './notifications';
import { useToast } from './Toast';

export interface UpNextItem {
  key: string;
  kind: 'watch' | 'read';
  title: string;
  subtitle: string;
  poster?: string;
  href: string;
  detailsHref: string;
  actionLabel: string;
  freshRelease: boolean;
  freshLabel?: string;
  freshNotificationKey?: string;
  percent?: number;
  updated: number;
  dismissProgress?: { mediaKey: string; entry: Progress };
  dismissReadingKey?: string;
}

export function buildUpNextQueue(library: Library): UpNextItem[] {
  const items: UpNextItem[] = [];
  const seen = new Set<string>();

  const unreadBySeries = new Map<number, { key: string; message: string; created: number; season?: number; episode?: number }>();
  const unreadByComic = new Map<string, { key: string; message: string; created: number }>();
  for (const [key, notif] of Object.entries(library.notifications)) {
    if (notif.read) continue;
    if (isComicNotification(notif) && notif.comicId) {
      const prev = unreadByComic.get(notif.comicId);
      if (!prev || notif.created > prev.created) {
        unreadByComic.set(notif.comicId, { key, message: notificationMessage(notif), created: notif.created });
      }
    } else if (notif.seriesId > 0 && !isAnnouncementNotification(notif)) {
      const prev = unreadBySeries.get(notif.seriesId);
      if (!prev || notif.created > prev.created) {
        unreadBySeries.set(notif.seriesId, {
          key,
          message: notificationMessage(notif),
          created: notif.created,
          season: notif.season,
          episode: notif.episode,
        });
      }
    }
  }

  // 1. Active video resumes
  for (const [mediaKey, entry] of resumeEntries(library)) {
    const item = entry.item;
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    const notif = item.type === 'tv' ? unreadBySeries.get(item.id) : undefined;
    const ep = entry.episode;
    const remMin = Math.max(1, Math.ceil((entry.duration - entry.time) / 60));
    items.push({
      key: item.key,
      kind: 'watch',
      title: item.title,
      subtitle: ep ? `S${ep.season} E${ep.number} · ${remMin} min left` : `${remMin} min left`,
      poster: item.poster,
      href: resumeHref(item, mediaKey, ep),
      detailsHref: titleHref(item),
      actionLabel: ep ? `Resume S${ep.season} E${ep.number}` : 'Resume',
      freshRelease: Boolean(notif),
      freshLabel: notif ? 'New episode' : undefined,
      freshNotificationKey: notif?.key,
      percent: progressPercent(entry),
      updated: Math.max(entry.updated, notif?.created ?? 0),
      dismissProgress: { mediaKey, entry },
    });
  }

  // 2. Active manga reads
  for (const entry of Object.values(library.reading)) {
    const comic = entry.item;
    if (seen.has(comic.key)) continue;
    seen.add(comic.key);
    const notif = unreadByComic.get(comic.id);
    items.push({
      key: comic.key,
      kind: 'read',
      title: comic.title,
      subtitle: `${entry.label} · Page ${entry.page}`,
      poster: comicCover(comic.poster, 256),
      href: readerHref(comic, entry.chapter, entry.language, entry.listPage, entry.page),
      detailsHref: webHref(`comic/${comic.id}`),
      actionLabel: 'Continue reading',
      freshRelease: Boolean(notif),
      freshLabel: notif ? 'New chapter' : undefined,
      freshNotificationKey: notif?.key,
      updated: Math.max(entry.updated, notif?.created ?? 0),
      dismissReadingKey: comic.key,
    });
  }

  // 3. Saved watching series & reading manga not yet in resume/reading
  for (const saved of Object.values(library.saved)) {
    if (seen.has(saved.key)) continue;
    if (effectiveWatchStatus(saved, library) !== 'watching') continue;
    seen.add(saved.key);
    if (saved.type === 'comic') {
      const comic = saved as Comic;
      const notif = unreadByComic.get(comic.id);
      items.push({
        key: comic.key,
        kind: 'read',
        title: comic.title,
        subtitle: comic.latestChapter ? `Latest: Ch. ${comic.latestChapter}` : 'Reading in Library',
        poster: comicCover(comic.poster, 256),
        href: webHref(`comic/${comic.id}`),
        detailsHref: webHref(`comic/${comic.id}`),
        actionLabel: 'Open manga',
        freshRelease: Boolean(notif),
        freshLabel: notif ? 'New chapter' : undefined,
        freshNotificationKey: notif?.key,
        updated: Math.max(saved.updated ?? saved.added, notif?.created ?? 0),
      });
    } else if (saved.type === 'tv') {
      const show = saved as Title;
      const notif = unreadBySeries.get(show.id);
      const hasEpisodeTarget = Boolean(notif?.season && notif?.episode);
      items.push({
        key: show.key,
        kind: 'watch',
        title: show.title,
        subtitle: notif ? notif.message : 'Up next in Library',
        poster: show.poster,
        href: hasEpisodeTarget
          ? playHref(show, { season: notif!.season!, number: notif!.episode! })
          : titleHref(show),
        detailsHref: titleHref(show),
        actionLabel: hasEpisodeTarget ? `Watch S${notif!.season} E${notif!.episode}` : 'Open series',
        freshRelease: Boolean(notif),
        freshLabel: notif ? 'New episode' : undefined,
        freshNotificationKey: notif?.key,
        updated: Math.max(saved.updated ?? saved.added, notif?.created ?? 0),
      });
    }
  }

  return items.sort((a, b) => {
    if (a.freshRelease !== b.freshRelease) return a.freshRelease ? -1 : 1;
    const aActive = Boolean(a.dismissProgress || a.dismissReadingKey);
    const bActive = Boolean(b.dismissProgress || b.dismissReadingKey);
    if (aActive !== bActive) return aActive ? -1 : 1;
    return b.updated - a.updated;
  });
}

export function UpNextQueue({ controls }: Readonly<{ controls: LibraryControls }>) {
  const { notify } = useToast();
  const [filter, setFilter] = useState<'all' | 'watch' | 'read'>('all');
  const queue = useMemo(() => buildUpNextQueue(controls.library), [controls.library]);

  if (!queue.length) return null;

  const watchCount = queue.filter(item => item.kind === 'watch').length;
  const readCount = queue.filter(item => item.kind === 'read').length;
  const heading = watchCount > 0 && readCount > 0
    ? 'Continue Watching & Reading'
    : (readCount > 0 ? 'Continue Reading' : 'Continue Watching');
  const visible = (filter === 'all' ? queue : queue.filter(item => item.kind === filter)).slice(0, 12);

  return (
    <section className="af-section af-up-next-section" aria-labelledby="continue-watching-heading">
      <header className="af-section-head">
        <div>
          <h2 id="continue-watching-heading">{heading}</h2>
          <p className="af-meta">Pick up where you left off</p>
        </div>
        <div className="af-up-next-head-actions">
          {watchCount > 0 && readCount > 0 && (
            <fieldset className="af-filters" aria-label="Filter continue queue">
              <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
                All ({queue.length})
              </button>
              <button type="button" aria-pressed={filter === 'watch'} onClick={() => setFilter('watch')}>
                Watch ({watchCount})
              </button>
              <button type="button" aria-pressed={filter === 'read'} onClick={() => setFilter('read')}>
                Read ({readCount})
              </button>
            </fieldset>
          )}
          <a className="af-text-link" href={webHref('history')}>Watch history</a>
        </div>
      </header>

      <div key={filter} className="af-up-next-rail">
        {visible.map(entry => (
          <article key={entry.key} className={`af-up-next-card ${entry.freshRelease ? 'is-fresh' : ''}`}>
            <a className="af-up-next-poster" href={entry.detailsHref}>
              <Artwork
                src={entry.poster}
                loading="lazy"
                alt={entry.title}
                fallback={<Icon name={entry.kind === 'read' ? 'book' : 'film'} />}
              />
              <span className="af-up-next-poster-overlay" aria-hidden="true">
                <Icon name={entry.kind === 'read' ? 'book' : 'play'} size="sm" />
              </span>
            </a>
            <div className="af-up-next-body">
              <div className="af-up-next-badges">
                <span className="af-up-next-kind">
                  {entry.kind === 'read' ? 'Manga' : 'Video'}
                </span>
                {entry.freshRelease && entry.freshLabel && (
                  <span className="af-up-next-fresh">{entry.freshLabel}</span>
                )}
              </div>
              <a className="af-up-next-title" href={entry.detailsHref} title={entry.title}>
                <strong>{entry.title}</strong>
              </a>
              <span className="af-meta af-up-next-sub">{entry.subtitle}</span>
              {entry.percent != null && entry.percent > 0 && (
                <progress className="af-progress" value={entry.percent} max={100} aria-hidden="true" />
              )}
              <div className="af-up-next-actions">
                <a
                  className="af-button af-primary af-control-compact af-up-next-cta"
                  href={entry.href}
                  onClick={() => {
                    if (entry.freshNotificationKey) void controls.markNotification(entry.freshNotificationKey);
                  }}
                >
                  <Icon name={entry.kind === 'read' ? 'book' : 'play'} size="sm" />
                  <span>{entry.actionLabel}</span>
                </a>
                {entry.dismissProgress && (
                  <button
                    type="button"
                    className="af-icon-button af-up-next-dismiss"
                    aria-label={`Dismiss ${entry.title} from Up Next`}
                    title="Dismiss"
                    onClick={() => {
                      const { mediaKey, entry: prog } = entry.dismissProgress!;
                      controls.recordProgress(mediaKey, null);
                      notify({
                        message: `Removed “${entry.title}” from Up Next.`,
                        tone: 'default',
                        action: { label: 'Undo', onAction: () => controls.recordProgress(mediaKey, { ...prog, updated: Date.now() }) },
                      });
                    }}
                  >
                    <Icon name="close" size="sm" />
                  </button>
                )}
                {entry.dismissReadingKey && (
                  <button
                    type="button"
                    className="af-icon-button af-up-next-dismiss"
                    aria-label={`Dismiss ${entry.title} from Up Next`}
                    title="Dismiss"
                    onClick={() => {
                      const key = entry.dismissReadingKey!;
                      const prev = controls.library.reading[key];
                      void controls.removeReading(key);
                      if (prev) {
                        notify({
                          message: `Removed “${entry.title}” from Up Next.`,
                          tone: 'default',
                          action: { label: 'Undo', onAction: () => { void controls.recordReading({ ...prev, updated: Date.now() }); } },
                        });
                      }
                    }}
                  >
                    <Icon name="close" size="sm" />
                  </button>
                )}
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
