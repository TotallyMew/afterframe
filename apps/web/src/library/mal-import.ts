import type { Title } from '../catalog';
import type { Library, SavedTitle, WatchStatus } from '../library';

export interface MalEntry {
  id: number; title: string; status: WatchStatus; watched: number; total: number; score: number; updated: number;
  finishedAt?: number; rewatching?: boolean;
}
export interface MalMatch {
  entry: MalEntry; item?: Title; watched?: string[]; aired?: string[]; coverageComplete?: boolean;
  mappedWatched?: number; expectedWatched?: number; position?: number; reason?: string; warning?: string;
}
const statusMap: Record<string, WatchStatus> = {
  '1': 'watching', '2': 'completed', '3': 'hold', '4': 'dropped', '6': 'planned',
  watching: 'watching', completed: 'completed', onhold: 'hold', dropped: 'dropped', plantowatch: 'planned',
};

export function parseMalXml(xml: string, now = Date.now()) {
  if (xml.length > 10000000 || /<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new Error('Choose a MAL export without custom XML entities, under 10 MB.');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'myanimelist') throw new Error('This is not a valid MyAnimeList XML export.');
  if (doc.querySelector('manga')) throw new Error('Choose your MAL Anime List export. Manga importing is not supported here.');
  const nodes = [...doc.documentElement.children].filter(node => node.localName === 'anime');
  if (!nodes.length || nodes.length > 5000) throw new Error('Choose an anime export containing between 1 and 5,000 entries.');
  const entries = new Map<number, MalEntry>();
  const issues: { title: string; reason: string }[] = [];
  for (const node of nodes) {
    const text = (name: string) => node.getElementsByTagName(name)[0]?.textContent?.trim() ?? '';
    const integer = (name: string) => /^\d+$/.test(text(name)) ? Number(text(name)) : NaN;
    const id = integer('series_animedb_id');
    const title = text('series_title').slice(0, 300);
    const statusKey = text('my_status').toLowerCase().replace(/[^a-z0-9]/g, '');
    const status = Object.hasOwn(statusMap, statusKey) ? statusMap[statusKey] : undefined;
    const watched = integer('my_watched_episodes'), total = integer('series_episodes'), score = integer('my_score');
    if (!Number.isSafeInteger(id) || id < 1 || id > 999999999 || !title || !status
      || !Number.isSafeInteger(watched) || watched < 0 || watched > 10000 || !Number.isSafeInteger(total) || total < 0 || total > 10000
      || (total > 0 && watched > total) || !Number.isInteger(score) || score < 0 || score > 10) {
      issues.push({ title: title || 'Unnamed entry', reason: 'Invalid or missing MAL ID, status, episode progress, or score.' });
      continue;
    }
    const rawUpdated = text('my_last_updated');
    const parsedUpdated = /^\d+$/.test(rawUpdated) ? Number(rawUpdated) * (Number(rawUpdated) < 1e12 ? 1000 : 1) : Date.parse(rawUpdated);
    const updated = Number.isFinite(parsedUpdated) && parsedUpdated > 0 ? Math.min(parsedUpdated, now) : now;
    const finish = text('my_finish_date');
    const finishedAt = /^\d{4}-\d{2}-\d{2}$/.test(finish) && !finish.includes('-00') ? Date.parse(finish) : NaN;
    const rewatching = text('my_rewatching') === '1';
    const entry: MalEntry = { id, title, status: rewatching ? 'watching' : status, watched, total, score, updated,
      ...(Number.isFinite(finishedAt) && finishedAt <= now ? { finishedAt } : {}), ...(rewatching ? { rewatching: true } : {}) };
    const previous = entries.get(id);
    if (previous) issues.push({ title, reason: 'Duplicate MAL ID; only the newest entry is used.' });
    if (!previous || previous.updated <= updated) entries.set(id, entry);
  }
  return { entries: [...entries.values()], issues };
}

export async function readMalExport(file: File) {
  if (file.size > 10000000) throw new Error('Choose an export under 10 MB.');
  const header = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  let stream = file.stream();
  if (header[0] === 0x1f && header[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') throw new Error('Unzip the export and choose the .xml file in this browser.');
    stream = stream.pipeThrough(new DecompressionStream('gzip'));
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: string[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 10000000) throw new Error('The uncompressed export must be under 10 MB.');
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parseMalXml(parts.join(''));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function previewMalEntries(entries: MalEntry[], signal: AbortSignal): Promise<MalMatch[]> {
  signal.throwIfAborted();
  const deadline = AbortSignal.timeout(120000);
  let retrySmaller = false;
  try {
    const response = await fetch('/api/import/mal/preview', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entries }), signal: AbortSignal.any([signal, deadline]) });
    // A proxy timeout may return HTML, so handle its status before reading JSON.
    retrySmaller = response.status === 502 || response.status === 504;
    if (retrySmaller) await response.body?.cancel();
    else {
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.results)) throw new Error(data.error || 'Could not match this import. Retry the preview.');
      return data.results;
    }
  } catch (problem) {
    signal.throwIfAborted();
    if (!deadline.aborted && !(problem instanceof DOMException && problem.name === 'TimeoutError')) throw problem;
    retrySmaller = true;
  }
  signal.throwIfAborted();
  if (retrySmaller && entries.length > 1) {
    const middle = Math.ceil(entries.length / 2);
    const first = await previewMalEntries(entries.slice(0, middle), signal);
    const second = await previewMalEntries(entries.slice(middle), signal);
    return [...first, ...second];
  }
  return entries.map(entry => ({ entry, reason: 'Catalog lookup timed out for this entry. Retry the preview to match it.' }));
}

export function buildMalLibraryImport(matches: MalMatch[], library: Library, overwrite = false, now = Date.now()): Partial<Library> {
  const saved: Library['saved'] = {}, watched: Library['watched'] = {}, ratings: Library['ratings'] = {};
  const watchedSeries = new Set(Object.keys(library.watched).filter(key => key.includes('/')).map(key => key.split('/')[0]));
  const alreadyWatched = (episode: string) => library.watched[episode] || library.watched[episode.replace('/cinesrc-', '/')];
  const groups = new Map<string, MalMatch[]>();
  for (const match of matches) {
    if (!match.item) continue;
    const group = groups.get(match.item.key) ?? [];
    group.push(match); groups.set(match.item.key, group);
  }
  for (const [key, group] of groups) {
    const item = group[0].item!;
    for (const match of group) for (const episode of match.watched ?? []) {
      if (episode !== key && !episode.startsWith(`${key}/cinesrc-s`)) continue;
      if (!alreadyWatched(episode)) watched[episode] = { item, updated: now };
      if (episode.includes('/')) watchedSeries.add(key);
    }
    const mainGroup = group.filter(match => !((match.position ?? 0) > 0 && (match.position ?? 0) < 100000));
    const statusGroup = mainGroup.length ? mainGroup : group;
    const ordered = [...statusGroup].sort((a, b) => (b.position ?? 0) - (a.position ?? 0) || b.entry.updated - a.entry.updated);
    let status = statusGroup.some(match => match.entry.status === 'watching') ? 'watching' as const : ordered[0].entry.status;
    const hasHistory = watchedSeries.has(key);
    if (item.type === 'tv' && (status === 'completed' || (status === 'planned' && hasHistory))) {
      const aired = new Set(group.flatMap(match => match.aired ?? []));
      const allWatched = group.some(match => match.coverageComplete) && aired.size > 0
        && [...aired].every(episode => alreadyWatched(episode) || watched[episode]);
      status = allWatched ? 'completed' : 'watching';
    }
    const existing = library.saved[key];
    if (!existing || overwrite) {
      const sources = new Map((existing?.malEntries ?? []).map(entry => [entry.id, entry]));
      for (const match of group) sources.set(match.entry.id, match.entry);
      const entry: SavedTitle = { ...item, added: existing?.added ?? now, updated: now, watchStatus: status,
        malEntries: [...sources.values()], ...(status === 'completed' ? { completedAt: Math.max(...group.map(match => match.entry.finishedAt ?? match.entry.updated)) } : {}) };
      saved[key] = entry;
    }
    if (!library.ratings[key] || overwrite) {
      const scored = group.filter(match => match.entry.score > 0).sort((a, b) => b.entry.updated - a.entry.updated || (b.position ?? 0) - (a.position ?? 0))[0];
      if (scored) ratings[key] = { item, score: scored.entry.score, scale: 10, updated: now };
    }
  }
  return { saved, watched, ratings };
}

export function malImportBatches(incoming: Partial<Library>) {
  const batches: Partial<Library>[] = [];
  let batch: Partial<Library> = {}, count = 0, bytes = 0;
  // Write episode history first so an account release check cannot reopen a
  // completed series before its imported watched episodes have arrived.
  for (const kind of ['watched', 'ratings', 'saved'] as const) for (const [key, value] of Object.entries(incoming[kind] ?? {})) {
    const entryBytes = new TextEncoder().encode(JSON.stringify({ key, value })).byteLength;
    if (count === 200 || bytes + entryBytes > 1500000) { if (count) batches.push(batch); batch = {}; count = 0; bytes = 0; }
    const bucket = (batch[kind] ??= {}) as Record<string, unknown>;
    bucket[key] = value; count++; bytes += entryBytes;
  }
  if (count) batches.push(batch);
  return batches;
}
