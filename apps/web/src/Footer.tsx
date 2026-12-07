import { webHref } from './catalog';
import { useSettings } from './settings-context';

export function Footer({
  onOpenShortcuts,
  onOpenWhatsNew,
}: Readonly<{
  onOpenShortcuts: () => void;
  onOpenWhatsNew?: (trigger: HTMLElement | null) => void;
}>) {
  const openSettings = useSettings();
  return <footer className="af-footer">
    <div className="af-wrap af-footer-inner">
      <div className="af-footer-brand">
        <a className="af-brand af-footer-wordmark" href={webHref('home')}>
          <img src="/art/favicon.svg" alt="" width={20} height={20} />afterframe
        </a>
        <p className="af-meta">
          Catalog powered by <a href="https://www.themoviedb.org/" target="_blank" rel="noopener noreferrer">TMDB</a>,{' '}
          <a href="https://mangadex.org/" target="_blank" rel="noopener noreferrer">MangaDex</a>,{' '}
          <a href="https://archive.org/" target="_blank" rel="noopener noreferrer">Internet Archive</a>,{' '}
          <a href="https://skipdb.tv/" target="_blank" rel="noopener noreferrer">SkipDB</a>,{' '}
          <a href="https://introdb.app/" target="_blank" rel="noopener noreferrer">IntroDB</a>,{' '}
          <a href="https://theintrodb.org/" target="_blank" rel="noopener noreferrer">TheIntroDB</a>, and{' '}
          <a href="https://aniskip.com/" target="_blank" rel="noopener noreferrer">AniSkip</a>.
        </p>
      </div>
      <nav className="af-footer-links" aria-label="Footer">
        <a className="af-text-link" href={webHref('movies')}>Movies</a>
        <a className="af-text-link" href={webHref('tv')}>TV Shows</a>
        <a className="af-text-link" href={webHref('anime')}>Anime</a>
        <a className="af-text-link" href={webHref('comics')}>Manga</a>
        <a className="af-text-link" href={webHref('new')}>New &amp; Upcoming</a>
        <a className="af-text-link" href={webHref('watchlist')}>Library</a>
        <a className="af-text-link" href={webHref('insights')}>Insights</a>
        <a className="af-text-link" href={webHref('party')}>Watch Party</a>
        <a className="af-text-link" href={webHref('couch')}>TV &amp; Couch Mode</a>
        <a className="af-text-link" href={webHref('remote')}>Phone Remote</a>
        {onOpenWhatsNew ? (
          <button type="button" className="af-text-link" onClick={event => onOpenWhatsNew(event.currentTarget)}>
            What’s new
          </button>
        ) : (
          <a className="af-text-link" href={webHref('whats-new')}>What’s new</a>
        )}
        <button type="button" className="af-text-link" onClick={event => openSettings('general', event.currentTarget)}>Settings</button>
        <button type="button" className="af-text-link af-footer-shortcuts" onClick={onOpenShortcuts}>
          Shortcuts <kbd className="af-kbd">?</kbd>
        </button>
      </nav>
    </div>
  </footer>;
}
