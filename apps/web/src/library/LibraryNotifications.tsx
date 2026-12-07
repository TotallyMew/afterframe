import { useState } from 'react';
import { AccountButton } from '../Account';
import { webHref } from '../catalog';
import { ActionLink, MutationStatus } from '../components';
import { EmptyState } from '../EmptyState';
import type { LibraryControls } from '../library';
import { isComicNotification, notificationDate, notificationHref, notificationMessage, notificationMutationKey } from '../notifications';
import { useSettings } from '../settings-context';
import { useToast } from '../Toast';

export function LibraryNotifications({ controls }: Readonly<{ controls: LibraryControls }>) {
  const { notify } = useToast();
  const openSettings = useSettings();
  const [filter, setFilter] = useState<'all' | 'unread' | 'tv' | 'comic'>('all');
  const entries = Object.entries(controls.library.notifications).sort(([, a], [, b]) => b.created - a.created);
  const unreadCount = entries.filter(([, entry]) => !entry.read).length;
  const readCount = entries.length - unreadCount;
  const mangaCount = entries.filter(([, entry]) => isComicNotification(entry)).length;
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
        actions={
          <>
            <ActionLink href={webHref('tv')}>Browse TV shows</ActionLink>
            <ActionLink href={webHref('comics')}>Browse manga</ActionLink>
            <button
              type="button"
              className="af-button af-secondary"
              onClick={event => openSettings('general', event.currentTarget, undefined, 'Notifications')}
            >
              Notification settings
            </button>
          </>
        }
      />
    );
  }

  const visible = entries.filter(([, entry]) => {
    const isComic = isComicNotification(entry);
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
        <div className="af-notif-toolbar-actions">
          {unreadCount > 0 && (
            <button
              type="button"
              className="af-button af-secondary"
              disabled={!controls.ready || controls.isPending('notifications-read-all')}
              onClick={() => {
                void controls.markAllNotificationsRead().then(ok => {
                  if (ok) notify({ message: 'All notifications marked as read.', tone: 'success' });
                  else notify({ message: 'Could not mark notifications as read.', tone: 'error' });
                });
              }}
            >
              Mark all as read
            </button>
          )}
          {readCount > 0 && (
            <button
              type="button"
              className="af-button af-secondary"
              disabled={!controls.ready || controls.isPending('notifications-clear-read')}
              onClick={() => {
                void controls.clearReadNotifications().then(ok => {
                  if (ok) notify({ message: 'Cleared read notifications.', tone: 'default' });
                  else notify({ message: 'Could not clear read notifications.', tone: 'error' });
                });
              }}
            >
              Clear read
            </button>
          )}
          <button
            type="button"
            className="af-button af-secondary"
            onClick={event => openSettings('general', event.currentTarget, undefined, 'Notifications')}
          >
            Settings
          </button>
        </div>
      </div>
      <MutationStatus itemKey="notifications-read-all" controls={controls} />
      <MutationStatus itemKey="notifications-clear-read" controls={controls} />

      {visible.length === 0 ? (
        <EmptyState compact icon="bell" title="All caught up" description="No matching notifications." actions={<button type="button" className="af-button af-secondary" onClick={() => setFilter('all')}>Show all notifications</button>} />
      ) : (
        <div className="af-notif-page-list">
          {visible.map(([key, entry]) => {
            const isComic = isComicNotification(entry);
            const href = notificationHref(entry);
            const date = notificationDate(entry.created);
            const itemMutationKey = notificationMutationKey(key);
            return (
              <article className={`af-activity-row ${entry.read ? '' : 'is-unread-row'}`} key={key}>
                <div>
                  <strong>
                    <a
                      href={href}
                      onClick={() => {
                        if (!entry.read) void controls.markNotification(key);
                      }}
                    >
                      {entry.title}
                    </a>
                    {isComic && <span className="af-whats-new-tag is-manga af-notif-kind-tag">Manga</span>}
                  </strong>
                  <p className="af-meta">{notificationMessage(entry)}</p>
                  {date && <time className="af-meta" dateTime={date.iso}>{date.label}</time>}
                </div>
                <div className="af-actions">
                  {entry.source?.startsWith('https://') && (
                    <a className="af-text-link af-notif-action" href={entry.source} target="_blank" rel="noopener noreferrer">Announcement</a>
                  )}
                  {!entry.read && (
                    <button
                      className="af-text-link af-notif-action"
                      type="button"
                      aria-label={`Mark notification for ${entry.title} as read`}
                      disabled={!controls.ready || controls.isPending(itemMutationKey)}
                      onClick={() => {
                        void controls.markNotification(key).then(ok => {
                          if (!ok) notify({ message: 'Could not mark notification as read.', tone: 'error' });
                        });
                      }}
                    >
                      Mark as read
                    </button>
                  )}
                  <button
                    className="af-text-link af-notif-action af-notif-dismiss"
                    type="button"
                    aria-label={`Dismiss notification for ${entry.title}`}
                    disabled={!controls.ready || controls.isPending(itemMutationKey)}
                    onClick={() => {
                      void controls.dismissNotification(key).then(ok => {
                        if (!ok) notify({ message: 'Could not dismiss notification.', tone: 'error' });
                      });
                    }}
                  >
                    Dismiss
                  </button>
                  <MutationStatus itemKey={itemMutationKey} controls={controls} />
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
