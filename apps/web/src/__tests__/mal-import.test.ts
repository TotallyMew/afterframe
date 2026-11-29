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
