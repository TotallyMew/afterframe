import { useState } from 'react';
import { AccountButton } from '../Account';
import { formatDate, webHref } from '../catalog';
import { ActionLink, MutationStatus } from '../components';
import { EmptyState } from '../EmptyState';
import type { LibraryControls } from '../library';
import { useToast } from '../Toast';

export function LibraryNotifications({ controls }: Readonly<{ controls: LibraryControls }>) {
  const { notify } = useToast();
  const [filter, setFilter] = useState<'all' | 'unread' | 'tv' | 'comic'>('all');
  const entries = Object.entries(controls.library.notifications).sort(([, a], [, b]) => b.created - a.created);
  const unreadCount = entries.filter(([, entry]) => !entry.read).length;
  const mangaCount = entries.filter(([, entry]) => entry.kind === 'comic' || Boolean(entry.comicId)).length;
  const tvCount = entries.length - mangaCount;

  if (!controls.account) {
    return (
      <EmptyState
        icon="bell"
        title="Follow release updates"
        description="Sign in to receive notifications for newly aired episodes, season premieres, and manga chapters."
        actions={<AccountButton className="af-button af-primary">Sign in</AccountButton>}
      />
    );
  }
  if (!entries.length) {
    return (
      <EmptyState
        icon="bell"
        title="All caught up"
        description="New episodes, season premieres, and manga chapters for followed titles will appear here."
        actions={<ActionLink href={webHref('tv')}>Browse TV shows</ActionLink>}
      />
    );
  }

  const visible = entries.filter(([, entry]) => {
    const isComic = entry.kind === 'comic' || Boolean(entry.comicId);
    if (filter === 'unread') return !entry.read;
    if (filter === 'comic') return isComic;
    if (filter === 'tv') return !isComic;
    return true;
  });

  return (
    <section className="af-lib-section" aria-label="Release notifications">
      <div className="af-lib-toolbar">
        <fieldset className="af-filters" aria-label="Filter notifications">
          <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
            All ({entries.length})
          </button>
          <button type="button" aria-pressed={filter === 'unread'} onClick={() => setFilter('unread')}>
            Unread ({unreadCount})
          </button>
          {tvCount > 0 && (
            <button type="button" aria-pressed={filter === 'tv'} onClick={() => setFilter('tv')}>
              TV &amp; Anime ({tvCount})
            </button>
          )}
          {mangaCount > 0 && (
            <button type="button" aria-pressed={filter === 'comic'} onClick={() => setFilter('comic')}>
              Manga ({mangaCount})
            </button>
          )}
        </fieldset>
        {unreadCount > 0 && (
          <button
            type="button"
            className="af-button af-secondary af-lib-clear-btn"
            disabled={!controls.ready || controls.isPending('notifications-read-all')}
            onClick={() => {
              void controls.markAllNotificationsRead().then(ok => {
                if (ok) notify({ message: 'All notifications marked as read.', tone: 'success' });
              });
            }}
          >
            Mark all as read
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <EmptyState compact icon="bell" title="All caught up" description="No matching notifications." actions={<button className="af-button af-secondary" onClick={() => setFilter('all')}>Show all notifications</button>} />
      ) : (
        <div className="af-notif-page-list">
          {visible.map(([key, entry]) => {
            const isComic = entry.kind === 'comic' || Boolean(entry.comicId);
            const href = isComic && entry.comicId ? webHref(`comic/${entry.comicId}`) : webHref(`tv/${entry.seriesId}`);
            return (
              <article className={`af-activity-row ${entry.read ? '' : 'is-unread-row'}`} key={key}>
                <div>
                  <strong>
                    <a href={href}>{entry.title}</a>
                    {isComic && <span className="af-whats-new-tag is-manga af-notif-kind-tag">Manga</span>}
                  </strong>
                  <p className="af-meta">{entry.message.replace(/ \(TMDb\)/gi, '')}</p>
                  <p className="af-meta">{formatDate(new Date(entry.created).toISOString())}</p>
                </div>
                <div className="af-actions">
                  {entry.source?.startsWith('https://') && (
                    <a className="af-text-link" href={entry.source} target="_blank" rel="noopener noreferrer">Announcement</a>
                  )}
                  {!entry.read && (
                    <button
                      className="af-text-link"
                      type="button"
                      disabled={!controls.ready || controls.isPending(key)}
                      onClick={() => void controls.markNotification(key)}
                    >
                      Mark as read
                    </button>
                  )}
                  <MutationStatus itemKey={key} controls={controls} />
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
