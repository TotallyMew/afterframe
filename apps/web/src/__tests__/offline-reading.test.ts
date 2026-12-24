import { afterEach, describe, expect, it, vi } from 'vitest';
import { acknowledgeOfflineReading, clearOfflineReading, mirrorOfflineReading, offlineReadingOwner, readOfflineReading, rememberReadingOwner, saveOfflineReading } from '../offline-reading';
import type { Reading } from '../library';

const reading: Reading = { item: { id: 'manga', key: 'comic-manga', type: 'comic', title: 'Offline manga' }, chapter: 'chapter-1', label: 'Chapter 1', language: 'en', page: 4, listPage: 1, updated: 100 };
afterEach(() => localStorage.clear());

describe('offline reading ownership and reconnect queue', () => {
  it('mirrors a library once while preserving newer device progress and pending writes', () => {
    saveOfflineReading({ ...reading, updated: 200, page: 6 }, 7);
    const pending = localStorage.getItem('afterframe.pendingPlayback.7');
    const storage = Object.hasOwn(localStorage, 'setItem') ? localStorage : Object.getPrototypeOf(localStorage);
    const writes = vi.spyOn(storage, 'setItem');
    try {
      mirrorOfflineReading([reading, ...Array.from({ length: 100 }, (_, i) =>
        ({ ...reading, item: { ...reading.item, key: 'comic-' + i } }))], 7);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(readOfflineReading('comic-99', 7)?.page).toBe(4);
      expect(readOfflineReading(reading.item.key, 7)?.page).toBe(6);
      expect(localStorage.getItem('afterframe.pendingPlayback.7')).toBe(pending);
    } finally { writes.mockRestore(); }
  });

  it('retains a device position and queues it for its original account across reloads', () => {
    rememberReadingOwner(7);
    saveOfflineReading(reading, 7);
    expect(offlineReadingOwner()).toBe(7);
    expect(readOfflineReading(reading.item.key)?.page).toBe(4);
    expect(JSON.parse(localStorage.getItem('afterframe.pendingPlayback.7')!)[`reading/${reading.item.key}`]).toEqual({ value: reading, at: 100 });
    rememberReadingOwner(8);
    expect(readOfflineReading(reading.item.key)).toBeUndefined();
    expect(localStorage.getItem('afterframe.pendingPlayback.8')).toBeNull();
    rememberReadingOwner(7);
    expect(readOfflineReading(reading.item.key)?.page).toBe(4);
  });

  it('does not replace newer local progress or acknowledge a newer queued write', () => {
    saveOfflineReading({ ...reading, updated: 200, page: 5 }, 7);
    saveOfflineReading(reading, 7, false);
    acknowledgeOfflineReading(7, reading.item.key, 100);
    expect(readOfflineReading(reading.item.key, 7)?.page).toBe(5);
    expect(JSON.parse(localStorage.getItem('afterframe.pendingPlayback.7')!)[`reading/${reading.item.key}`].at).toBe(200);
    acknowledgeOfflineReading(7, reading.item.key, 200);
    expect(JSON.parse(localStorage.getItem('afterframe.pendingPlayback.7')!)).toEqual({});
  });

  it('keeps guest progress separate and clears the local journal on sign-out', () => {
    saveOfflineReading(reading, null);
    rememberReadingOwner(7);
    saveOfflineReading({ ...reading, page: 6 }, 7);
    clearOfflineReading(7);
    expect(readOfflineReading(reading.item.key, 7)).toBeUndefined();
    expect(readOfflineReading(reading.item.key, null)?.page).toBe(4);
  });
});
