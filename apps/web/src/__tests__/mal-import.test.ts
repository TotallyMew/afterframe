import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as malTools from '../library/mal-import';
import { MalImport } from '../library/MalImport';
import { buildMalLibraryImport, malImportBatches, parseMalXml, type MalEntry, type MalMatch } from '../library/mal-import';
import type { Library, LibraryControls } from '../library';

const entry: MalEntry = { id: 10, title: 'Anime season 1', status: 'completed', watched: 2, total: 2, score: 8, updated: 100 };
const item = { key: 'tv-1', id: 1, type: 'tv' as const, title: 'Whole series', totalEpisodes: 4 };
const empty = (): Library => ({ saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {} });
const match: MalMatch = { entry, item, watched: ['tv-1/cinesrc-s1e1', 'tv-1/cinesrc-s1e2'], aired: ['tv-1/cinesrc-s1e1', 'tv-1/cinesrc-s1e2', 'tv-1/cinesrc-s2e1', 'tv-1/cinesrc-s2e2'], coverageComplete: true, position: 100002 };
const xml = (status = 'Completed', watched = '2', id = '10') => `<anime><series_animedb_id>${id}</series_animedb_id><series_title><![CDATA[Anime & story]]></series_title><series_episodes>2</series_episodes><my_watched_episodes>${watched}</my_watched_episodes><my_status>${status}</my_status><my_score>8</my_score><my_last_updated>1700000000</my_last_updated></anime>`;

describe('MyAnimeList import', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  it('parses numeric and named statuses, preserves scores, and reports malformed and duplicate entries', () => {
    const parsed = parseMalXml(`<myanimelist>${xml()}${xml('3', '1', '11')}${xml('6', '0', '12')}${xml('nonsense', '0', '13')}${xml('2', '9', '14')}${xml()}</myanimelist>`);
    expect(parsed.entries.map(row => row.status)).toEqual(['completed', 'hold', 'planned']);
    expect(parsed.entries[0].title).toBe('Anime & story');
    expect(parsed.entries[0].score).toBe(8);
    expect(parsed.entries[0].updated).toBe(1700000000000);
    expect(parsed.issues).toHaveLength(3);
    expect(() => parseMalXml('<!DOCTYPE myanimelist [<!ENTITY secret SYSTEM "file:///secret">]><myanimelist/>')).toThrow();
    expect(() => parseMalXml('<myanimelist><manga/></myanimelist>')).toThrow(/Anime List/);
    expect(() => parseMalXml('<broken>')).toThrow();
    expect(parseMalXml(`<myanimelist>${xml('constructor')}</myanimelist>`).entries).toHaveLength(0);
  });

  it('never completes the whole show from one completed season, but combines correctly mapped seasons', () => {
    const first = buildMalLibraryImport([match], empty(), false, 1000);
    expect(first.saved?.[item.key].watchStatus).toBe('watching');
    expect(Object.keys(first.watched!)).toHaveLength(2);
    const second: MalMatch = { ...match, entry: { ...entry, id: 11, score: 9, updated: 200 }, watched: ['tv-1/cinesrc-s2e1', 'tv-1/cinesrc-s2e2'], position: 200002 };
    const full = buildMalLibraryImport([match, second], empty(), false, 1000);
    expect(full.saved?.[item.key].watchStatus).toBe('completed');
    expect(full.saved?.[item.key].malEntries?.map(row => row.score)).toEqual([8, 9]);
    expect(full.ratings?.[item.key].score).toBe(9);
    expect(full.ratings?.[item.key].scale).toBe(10);
    expect(Object.keys(full.watched!)).toHaveLength(4);
    expect(buildMalLibraryImport([{ ...match, coverageComplete: false }], empty()).saved?.[item.key].watchStatus).toBe('watching');
    const currentSeason = { ...match, aired: match.watched };
    const futureSeason = { ...match, entry: { ...entry, id: 11, status: 'planned' as const, watched: 0 }, watched: [], aired: match.watched, position: 200002 };
    expect(buildMalLibraryImport([currentSeason, futureSeason], empty()).saved?.[item.key].watchStatus).toBe('completed');
    // A transient coverage miss on one season must not downgrade the series when another season in the same group has complete aired coverage and all episodes are watched.
    const partialS1: MalMatch = { ...match, coverageComplete: false, aired: ['tv-1/cinesrc-s1e1', 'tv-1/cinesrc-s1e2'] };
    expect(buildMalLibraryImport([partialS1, second], empty()).saved?.[item.key].watchStatus).toBe('completed');
    // A Season 0 special/OVA marked Watching must not override a completed main series.
    const watchingSpecial: MalMatch = {
      ...match,
      entry: { ...entry, id: 12, title: 'Final Chapters Special', status: 'watching', watched: 1, total: 2 },
      watched: ['tv-1/cinesrc-s0e36'],
      position: 37,
    };
    expect(buildMalLibraryImport([match, second, watchingSpecial], empty()).saved?.[item.key].watchStatus).toBe('completed');
    // A special-only group still stays Watching when regular episodes are unwatched.
    expect(buildMalLibraryImport([watchingSpecial], empty()).saved?.[item.key].watchStatus).toBe('watching');
  });

  it('keeps existing statuses and scores by default and merges episode marks idempotently', () => {
    const library = empty();
    library.saved[item.key] = { ...item, added: 1, watchStatus: 'dropped' };
    library.ratings[item.key] = { item, score: 4, scale: 10, updated: 1 };
    library.watched['tv-1/s1e1'] = { item, updated: 1 };
    const incoming = buildMalLibraryImport([match], library, false, 1000);
    expect(incoming.saved).toEqual({}); expect(incoming.ratings).toEqual({});
    expect(Object.keys(incoming.watched!)).toEqual(['tv-1/cinesrc-s1e2']);
    const overwrite = buildMalLibraryImport([match], library, true, 1000);
    expect(overwrite.saved?.[item.key].watchStatus).toBe('watching');
    expect(overwrite.saved?.[item.key].added).toBe(1);
    expect(overwrite.saved?.[item.key].updated).toBe(1000);
    expect(overwrite.ratings?.[item.key].score).toBe(8);
  });

  it('retains unscored entries without inventing ratings and batches long histories before statuses', () => {
    const incoming = buildMalLibraryImport([{ ...match, entry: { ...entry, score: 0, status: 'hold' } }], empty());
    expect(incoming.ratings).toEqual({});
    expect(incoming.saved?.[item.key].watchStatus).toBe('hold');
    incoming.watched = Object.fromEntries(Array.from({ length: 5001 }, (_, index) => [`tv-1/cinesrc-s1e${index + 1}`, { item, updated: 1 }]));
    const batches = malImportBatches(incoming);
    expect(batches.reduce((sum, batch) => sum + Object.keys(batch.watched ?? {}).length, 0)).toBe(5001);
    expect(batches.slice(0, -1).every(batch => !batch.saved)).toBe(true);
    expect(batches.every(batch => Object.values(batch).reduce((sum, bucket) => sum + Object.keys(bucket).length, 0) <= 200)).toBe(true);
  });

  it('splits gateway timeout batches and keeps successful matches in order', async () => {
    const entries = Array.from({ length: 10 }, (_, index) => ({ ...entry, id: index + 1 }));
    const sizes: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const batch = JSON.parse(init!.body as string).entries as MalEntry[];
      sizes.push(batch.length);
      return batch.length > 2 ? new Response('<html>Gateway Timeout</html>', { status: 504 })
        : new Response(JSON.stringify({ results: batch.map(row => ({ ...match, entry: row })) }));
    });
    const results = await malTools.previewMalEntries(entries, new AbortController().signal);
    expect(sizes).toEqual([10, 5, 3, 2, 1, 2, 5, 3, 2, 1, 2]);
    expect(results.map(result => result.entry.id)).toEqual(entries.map(row => row.id));
    expect(results.every(result => result.item)).toBe(true);
  });

  it('isolates a title that still times out and continues matching other entries', async () => {
    const entries = [entry, { ...entry, id: 11 }];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const batch = JSON.parse(init!.body as string).entries as MalEntry[];
      if (batch.some(row => row.id === entry.id)) throw new DOMException('Too slow', 'TimeoutError');
      return new Response(JSON.stringify({ results: batch.map(row => ({ ...match, entry: row })) }));
    });
    const results = await malTools.previewMalEntries(entries, new AbortController().signal);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(results[0].item).toBeUndefined();
    expect(results[0].reason).toContain('timed out');
    expect(results[1].entry.id).toBe(11);
    expect(results[1].item).toEqual(item);
  });

  it('never retries cancelled previews or non-timeout server errors', async () => {
    const controller = new AbortController();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Cancelled', 'AbortError');
    });
    await expect(malTools.previewMalEntries([entry, entry], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValue(new Response(JSON.stringify({ error: 'Connect the catalog' }), { status: 503 }));
    await expect(malTools.previewMalEntries([entry, entry], new AbortController().signal)).rejects.toThrow('Connect the catalog');
    expect(fetch).toHaveBeenCalledTimes(2);
    const cancelled = new AbortController(); cancelled.abort();
    await expect(malTools.previewMalEntries([entry], cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('stops a batched import if the signed-in account changes instead of writing to the new account', async () => {
    const watched = Array.from({ length: 201 }, (_, index) => `tv-1/cinesrc-s1e${index + 1}`);
    vi.spyOn(malTools, 'readMalExport').mockResolvedValue({ entries: [entry], issues: [] });
    vi.spyOn(malTools, 'previewMalEntries').mockResolvedValue([{ ...match, watched, aired: watched }]);
    let finish!: (value: { totalImported: number; skipped: number }) => void;
    const importLibrary = vi.fn<LibraryControls['importLibrary']>(() => new Promise<{ totalImported: number; skipped: number }>(resolve => { finish = resolve; }));
    const controls = { ready: true, account: { id: 1, username: 'first' }, library: empty(), libraryBusy: false, importLibrary } as unknown as LibraryControls;
    const { rerender } = render(createElement(MalImport, { controls }));
    fireEvent.click(screen.getByRole('button', { name: 'Import MyAnimeList' }));
    fireEvent.change(screen.getByLabelText('MyAnimeList export file'), { target: { files: [new File(['fixture'], 'list.xml')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Review import' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Import selected entries' }));
    await waitFor(() => expect(importLibrary).toHaveBeenCalledTimes(1));
    rerender(createElement(MalImport, { controls: { ...controls, account: { id: 2, username: 'second' } } }));
    await act(async () => { finish({ totalImported: 200, skipped: 0 }); });
    expect(importLibrary).toHaveBeenCalledTimes(1);
    expect(importLibrary.mock.calls[0][1]).toEqual({ expectedAccountId: 1, source: 'mal' });
    expect(screen.getByRole('alert').textContent).toContain('account changed');
  });
});
