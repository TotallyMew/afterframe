import { formatDate, webHref } from './catalog';
import type { Notification } from './library';

export function isComicNotification(entry: Notification): boolean {
  return entry.kind === 'comic' || Boolean(entry.comicId);
}

export function isAnnouncementNotification(entry: Notification): boolean {
  if (entry.category === 'announcement') return true;
  return Boolean(entry.source) || /\bannounced\b/i.test(entry.message);
}

export function notificationHref(entry: Notification): string {
  if (isComicNotification(entry) && entry.comicId) {
    return webHref(`comic/${entry.comicId}`);
  }
  return entry.seriesId > 0 ? webHref(`tv/${entry.seriesId}`) : webHref('notifications');
}

export function notificationMessage(entry: Notification): string {
  return entry.message.replace(/ \(TMDb\)/gi, '');
}

export function notificationDate(created: number): { iso: string; label: string } | null {
  if (typeof created !== 'number' || !Number.isFinite(created)) return null;
  const date = new Date(created);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  return { iso, label: formatDate(iso) };
}

export function notificationMutationKey(key: string): string {
  return `notification/${key}`;
}
