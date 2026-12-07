import { useEffect, useState } from 'react';
import { webHref } from '../catalog';
import { Loading } from '../components';
import { EmptyState } from '../EmptyState';
import { InlineMessage } from '../Feedback';
import type { LibraryControls } from '../library';
import { formatBytesCompact, listOfflineChapters, removeOfflineChapter, type OfflineChapterMeta } from '../offline-manga';
import { offlineReadingOwner, readOfflineReading } from '../offline-reading';

export function LibraryDownloads({ controls }: Readonly<{ controls: LibraryControls }>) {
  const [chapters, setChapters] = useState<OfflineChapterMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState('');

  useEffect(() => {
    document.title = 'Downloads · Afterframe';
    let active = true;
    const refresh = () => {
      void listOfflineChapters().then(list => {
        if (active) { setChapters(list); setLoading(false); }
      }).catch(error => {
        if (active) { setError(error instanceof Error ? error.message : 'Downloads could not be opened. Check that browser storage is enabled, then reload.'); setLoading(false); }
      });
    };
    refresh();
    window.addEventListener('afterframe-downloads-changed', refresh);
    window.addEventListener('focus', refresh);
    return () => { active = false; window.removeEventListener('afterframe-downloads-changed', refresh); window.removeEventListener('focus', refresh); };
  }, []);

  async function remove(chapter: OfflineChapterMeta) {
    setRemoving(chapter.key);
    setError('');
    try { await removeOfflineChapter(chapter.comicId, chapter.chapterId); }
    catch { setError('This download could not be removed. Try again.'); }
    finally { setRemoving(''); }
  }

  if (loading) return <Loading shape="rows" label="Opening downloads…" />;
  const groups = new Map<string, OfflineChapterMeta[]>();
  for (const chapter of chapters) {
    const group = groups.get(chapter.comicId) ?? [];
    group.push(chapter);
    groups.set(chapter.comicId, group);
  }
  const bytes = chapters.reduce((total, chapter) => total + chapter.totalBytes, 0);
  return <section className="af-lib-section af-downloads" aria-label="Downloaded chapters">
    <p className="af-meta" role="status" aria-atomic="true">
      {chapters.length ? `${chapters.length} ${chapters.length === 1 ? 'chapter' : 'chapters'} · ${formatBytesCompact(bytes)} saved on this device. Open them here without an internet connection.` : 'Downloads are stored in this browser on this device.'}
    </p>
    {error && <InlineMessage>{error}</InlineMessage>}
    {!chapters.length && <EmptyState icon="book" title="Take a chapter with you" description="Open a manga and download chapters from its Downloads menu, or save the current chapter in the reader’s settings." actions={<a className="af-button af-secondary" href={webHref('comics')}>Browse manga</a>} />}
    {[...groups.values()].sort((a, b) => a[0].comicTitle.localeCompare(b[0].comicTitle)).map(group => {
      const { comicId, comicTitle } = group[0];
      const owner = controls.ready ? controls.account?.id ?? null : offlineReadingOwner();
      const local = readOfflineReading(`comic-${comicId}`, owner);
      const server = controls.ready ? controls.library.reading[`comic-${comicId}`] : undefined;
      const recent = local && local.updated > (server?.updated ?? 0) ? local : server;
      return <section className="af-download-group" key={comicId} aria-label={`${comicTitle} downloads`}>
        <h2>{comicTitle}</h2>
        <ul className="af-download-list">
          {group.sort((a, b) => String(a.chapterNumber ?? a.chapterLabel).localeCompare(String(b.chapterNumber ?? b.chapterLabel), undefined, { numeric: true })).map(chapter => {
            const resume = recent?.chapter === chapter.chapterId ? Math.min(chapter.pageCount, recent.page) : 0;
            const params = new URLSearchParams({ lang: chapter.language, back: '/downloads' });
            if (resume > 1) params.set('position', String(resume));
            return <li className="af-download-row" key={chapter.key}>
              <a className="af-download-open" href={webHref(`comic/${comicId}/read/${encodeURIComponent(chapter.chapterId)}?${params}`)}>
                <strong>{chapter.chapterLabel}</strong>
                <span className="af-meta">{resume > 1 ? `Continue at page ${resume} · ` : ''}{chapter.pageCount} pages · {chapter.language.toUpperCase()} · {formatBytesCompact(chapter.totalBytes)}</span>
              </a>
              <button type="button" className="af-button af-secondary af-control-compact" disabled={Boolean(removing)} aria-label={`Remove ${chapter.chapterLabel} of ${comicTitle} from downloads`} onClick={() => void remove(chapter)}>{removing === chapter.key ? 'Removing…' : 'Remove'}</button>
            </li>;
          })}
        </ul>
      </section>;
    })}
    {chapters.length > 0 && <p className="af-meta">Clearing browser data removes these downloads. Your reading position stays on this device and syncs when the same account reconnects.</p>}
  </section>;
}
