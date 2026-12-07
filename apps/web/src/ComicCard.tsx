import { comicCover, comicCoverSet, comicDetailsHref, routeWithParams, webHref, type Comic } from './catalog';
import { Artwork, Icon, SaveButton, Score } from './components';
import type { LibraryControls } from './library';
import { currentLocationHref, currentSearchParams } from './router';

export const comicFormatOptions = [['', 'All'], ['manga', 'Manga'], ['manhwa', 'Manhwa'], ['manhua', 'Manhua']] as const;
export const comicStatusOptions = [['ongoing', 'Ongoing'], ['completed', 'Completed'], ['hiatus', 'On hiatus'], ['cancelled', 'Cancelled']] as const;
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function releasedAgo(iso?: string, now = Date.now()) {
  const time = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(time)) return '';
  const minutes = Math.max(0, Math.round((now - time) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.round(days / 7)}w ago`;
  if (days < 365) return `${Math.round(days / 30)}mo ago`;
  return `${Math.round(days / 365)}y ago`;
}

function comicFormatLabel(format?: string) {
  return comicFormatOptions.find(([key]) => key && key === format)?.[1] ?? 'Manga';
}

function ComicCardMeta({ item }: Readonly<{ item: Comic }>) {
  const ago = releasedAgo(item.latestAt);
  if (ago && item.latestAt) {
    const chapter = item.latestChapter ? `Ch. ${item.latestChapter}` : 'Updated';
    const chapterTitle = item.latestChapter ? `Chapter ${item.latestChapter}` : 'Latest chapter';
    const releasedAt = fullDate.format(new Date(item.latestAt));
    return <>
      <time dateTime={item.latestAt} title={`${chapterTitle} released ${releasedAt}`}>{chapter} · {ago}</time>
      {' · '}
      {comicFormatLabel(item.format)}
    </>;
  }
  return <>{comicFacts(item)}</>;
}

export function comicHref(item: Pick<Comic, 'id'>) {
  return comicDetailsHref(item.id);
}

export function readerHref(item: Pick<Comic, 'id'>, chapter: string, language: string, page = 1, position = 1) {
  const variables = new URLSearchParams({ lang: language });
  if (page > 1) variables.set('page', String(page));
  if (position > 1) variables.set('position', String(position));
  const prior = currentLocationHref();
  const back = prior.startsWith('/comic/') ? currentSearchParams().get('back') : prior;
  if (back) variables.set('back', back);
  return webHref(routeWithParams(`comic/${encodeURIComponent(item.id)}/read/${encodeURIComponent(chapter)}`, variables));
}

export function comicFacts(item: Comic, includeChapters = true) {
  const format = comicFormatLabel(item.format);
  const status = comicStatusOptions.find(([key]) => key === item.status)?.[1];
  const chapters = includeChapters ? (item.chapterCount || item.lastChapter) : '';
  const chapterLabel = chapters ? `${chapters} ch` : '';
  return [format, chapterLabel || item.year, status].filter(Boolean).join(' · ');
}

export function ComicCard({ item, controls, href, context, eager, onDismiss }: Readonly<{
  item: Comic; controls: LibraryControls; href?: string; context?: string; eager?: boolean; onDismiss?: () => void;
}>) {
  const cover = comicCover(item.poster);
  return <article className="af-media-card"><a href={href || comicHref(item)}>
    <span className="af-poster">
      <Artwork src={cover} srcSet={comicCoverSet(item.poster)} sizes="(max-width: 480px) 46vw, (max-width: 760px) 31vw, (max-width: 1040px) 23vw, 220px" loading={eager ? 'eager' : 'lazy'} decoding="async" fallback={<Icon name="book" />} />
    </span>
    <strong title={item.title}>{item.title}</strong>
    <span className="af-card-meta">{context || <ComicCardMeta item={item} />}</span>
    {!context && <span className="af-card-ratings">
      <Score mal={item.mal} malDecimals={1} />
    </span>}
  </a>
    {onDismiss ? <button type="button" className="af-icon-button af-card-save af-card-dismiss"
      aria-label={`Remove ${item.title} from Continue reading`} title="Remove from Continue reading"
      onClick={onDismiss}><Icon name="close" /></button>
      : <SaveButton item={item} controls={controls} compact />}
  </article>;
}
