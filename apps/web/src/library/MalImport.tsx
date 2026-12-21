import { ModalToastHost } from '../Toast';
import { Dialog } from '@base-ui/react/dialog';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components';
import { watchStatuses, type LibraryControls } from '../library';
import { SwitchField } from '../UiControls';
import { buildMalLibraryImport, malImportBatches, previewMalEntries, readMalExport, type MalMatch } from './mal-import';

export function MalImport({ controls }: Readonly<{ controls: LibraryControls }>) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File>();
  const [matches, setMatches] = useState<MalMatch[]>([]);
  const [issues, setIssues] = useState<{ title: string; reason: string }[]>([]);
  const [excluded, setExcluded] = useState<number[]>([]);
  const [overwrite, setOverwrite] = useState(false);
  const [phase, setPhase] = useState<'choose' | 'matching' | 'review' | 'importing' | 'done'>('choose');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const owner = controls.account?.id ?? null;
  const previewOwner = useRef(owner);
  const busy = phase === 'matching' || phase === 'importing';
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (previewOwner.current === owner) return;
    controller.current?.abort();
    setMatches([]); setPhase('choose'); setError(open ? 'Your signed-in account changed. Review the import again.' : '');
    previewOwner.current = owner;
  }, [owner, open]);

  async function review() {
    if (!file || busy) return;
    const task = new AbortController(); controller.current = task;
    previewOwner.current = owner;
    setPhase('matching'); setError(''); setMessage('Reading export…'); setMatches([]); setExcluded([]);
    try {
      const parsed = await readMalExport(file);
      if (task.signal.aborted) return;
      setIssues(parsed.issues);
      const resolved: MalMatch[] = [];
      for (let start = 0; start < parsed.entries.length; start += 10) {
        setMessage(`Matching ${Math.min(start + 10, parsed.entries.length)} of ${parsed.entries.length} MAL entries…`);
        resolved.push(...await previewMalEntries(parsed.entries.slice(start, start + 10), task.signal));
      }
      if (task.signal.aborted) return;
      setMatches(resolved); setPhase('review'); setMessage('');
    } catch (problem) {
      if (!task.signal.aborted) { setError(problem instanceof Error ? problem.message : 'Could not read this export.'); setPhase('choose'); setMessage(''); }
    }
  }

  const selected = matches.filter(match => match.item && !excluded.includes(match.entry.id));
  const incoming = buildMalLibraryImport(selected, controls.library, overwrite);
  const titleCount = Object.keys(incoming.saved ?? {}).length;
  const watchedCount = Object.keys(incoming.watched ?? {}).length;
  const ratingCount = Object.keys(incoming.ratings ?? {}).length;
  const countLabel = (count: number, noun: string, plural = `${noun}s`) => `${count} ${count === 1 ? noun : plural}`;
  async function apply() {
    if (!selected.length || busy || !controls.ready || controls.libraryBusy || previewOwner.current !== owner) return;
    const targetOwner = previewOwner.current;
    const latestIncoming = buildMalLibraryImport(selected, controls.library, overwrite);
    const latestTitles = Object.keys(latestIncoming.saved ?? {}).length;
    const latestWatched = Object.keys(latestIncoming.watched ?? {}).length;
    const latestMovies = Object.keys(latestIncoming.watched ?? {}).filter(key => !key.includes('/')).length;
    const latestRatings = Object.keys(latestIncoming.ratings ?? {}).length;
    const batches = malImportBatches(latestIncoming);
    setPhase('importing'); setError('');
    let skipped = 0;
    try {
      for (let index = 0; index < batches.length; index++) {
        if (previewOwner.current !== targetOwner) throw new Error('Your signed-in account changed. Review the import again.');
        setMessage(`Importing ${index + 1} of ${batches.length} batches…`);
        const result = await controls.importLibrary(batches[index], { expectedAccountId: targetOwner, source: 'mal' });
        skipped += result.skipped;
      }
      setPhase('done');
      setMessage(skipped ? 'Import finished. Some existing or newer data was kept, or your library has reached its limit.'
        : `Imported ${countLabel(latestTitles, 'title')}, ${countLabel(latestWatched - latestMovies, 'watched episode')}${latestMovies ? ` and ${countLabel(latestMovies, 'watched movie')}` : ''}, and ${countLabel(latestRatings, 'rating')}.`);
    } catch (problem) {
      if (previewOwner.current !== targetOwner) return;
      setPhase('review'); setMessage('');
      setError(`${problem instanceof Error ? problem.message : 'Import stopped.'} Completed changes are saved. You can retry to merge the remaining entries.`);
    }
  }

  function close() {
    if (phase === 'importing') return;
    controller.current?.abort(); setOpen(false);
    if (phase === 'matching') { setPhase('choose'); setMessage(''); }
  }
  return <Dialog.Root open={open} onOpenChange={next => { if (next) { setOpen(true); if (phase === 'done') { setPhase('choose'); setMatches([]); setMessage(''); } } else close(); }}>
    <Dialog.Trigger className="af-button af-secondary" disabled={!controls.ready || controls.libraryBusy}>Import MyAnimeList</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="af-scrim" />
      <Dialog.Popup className="af-modal af-mal-import">
        <header className="af-section-head"><Dialog.Title>Import MyAnimeList</Dialog.Title>
          <Dialog.Close className="af-icon-button" disabled={phase === 'importing'} aria-label="Close MAL import"><Icon name="close" /></Dialog.Close>
        </header>
        <Dialog.Description className="af-meta">Bring your anime statuses, watched episodes, and 1–10 scores into {owner ? 'your account library' : 'this browser’s library'}.</Dialog.Description>
        {phase === 'choose' && <form onSubmit={event => { event.preventDefault(); void review(); }}>
          <p className="af-meta">Download your Anime List from <a className="af-text-link" href="https://myanimelist.net/panel.php?go=export" target="_blank" rel="noopener noreferrer">MAL’s export page</a>, then choose the .xml or .xml.gz file.</p>
          <input ref={fileInput} className="sr-only" tabIndex={-1} type="file" accept=".xml,.gz,application/xml,text/xml,application/gzip" aria-label="MyAnimeList export file" onChange={event => { setFile(event.target.files?.[0]); setError(''); }} />
          <div className="af-actions"><button type="button" className="af-button af-secondary" onClick={() => fileInput.current?.click()}>Choose export file</button><span className="af-meta af-mal-filename">{file?.name || 'No file selected'}</span></div>
          <button type="submit" className="af-button af-primary" disabled={!file}>Review import</button>
        </form>}
        {busy && <div className="af-state" aria-live="polite"><p>{message}</p>{phase === 'matching' && <button type="button" className="af-text-link" onClick={() => { controller.current?.abort(); setPhase('choose'); setMessage(''); }}>Cancel matching</button>}</div>}
        {phase === 'review' && <>
          <p className="af-meta">{countLabel(selected.length, 'MAL entry', 'MAL entries')} selected. Ready to add {countLabel(titleCount, 'title')}, {countLabel(watchedCount, 'watched item')}, and {countLabel(ratingCount, 'rating')}.</p>
          <SwitchField label="Update existing statuses and ratings" description="Off keeps your current statuses and scores. Verified watched episodes are merged in either case." checked={overwrite} onChange={setOverwrite} />
          <details><summary>How statuses and scores are imported</summary><p className="af-meta">A completed MAL season marks its episodes watched. The whole series is Completed only when all aired episodes are covered. Rewatching becomes Watching. When seasons have different scores, the most recently updated score is used for the series; each source score is retained with newly imported titles.</p></details>
          <details open><summary>Review {countLabel(matches.length, 'entry', 'entries')}</summary>
            <ul className="af-mal-review">{matches.map(match => <li key={match.entry.id}>
              <label><input type="checkbox" checked={Boolean(match.item) && !excluded.includes(match.entry.id)} disabled={!match.item}
                onChange={event => setExcluded(current => event.target.checked ? current.filter(id => id !== match.entry.id) : [...current, match.entry.id])} />
                <span><strong>{match.entry.title}</strong><small>{match.item ? `${match.item.title} · ${watchStatuses[incoming.saved?.[match.item.key]?.watchStatus ?? controls.library.saved[match.item.key]?.watchStatus ?? 'planned']} · ${match.mappedWatched ?? 0}/${match.expectedWatched ?? 0} watched episodes mapped` : match.reason}</small>
                  <small>MAL: {watchStatuses[match.entry.status]} · {match.entry.score ? `${match.entry.score}/10` : 'Unscored'}</small>
                  {match.warning && <small>{match.warning}</small>}{match.entry.rewatching && <small>Rewatching imports as Watching.</small>}</span>
              </label>
            </li>)}</ul>
          </details>
          {issues.length > 0 && <details><summary>{issues.length} export entries need attention</summary><ul className="af-mal-review">{issues.map((issue, index) => <li key={index}><strong>{issue.title}</strong><p className="af-meta">{issue.reason}</p></li>)}</ul></details>}
          <div className="af-actions"><button className="af-button af-primary" type="button" disabled={!controls.ready || controls.libraryBusy || !selected.length || (!titleCount && !watchedCount && !ratingCount)} onClick={() => void apply()}>Import selected entries</button>
            <button className="af-button af-secondary" type="button" onClick={() => { setPhase('choose'); setMatches([]); }}>Choose another file</button></div>
        </>}
        {phase === 'done' && <p role="status">{message}</p>}
        {error && <p className="af-state" role="alert">{error}</p>}
        <ModalToastHost />
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
