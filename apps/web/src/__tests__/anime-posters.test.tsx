import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AnimePage } from '../Discovery';
import type { LibraryControls } from '../library';

afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); });

it('renders large-source seasonal artwork while retaining older responses and safe image origins', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ results: [
    { id: 1, title: { english: 'High resolution anime' }, coverImage: { extraLarge: 'https://s4.anilist.co/high.jpg', large: 'https://s4.anilist.co/small.jpg' } },
    { id: 2, title: { english: 'Older catalog response' }, coverImage: { large: 'https://s4.anilist.co/older.jpg' } },
    { id: 3, title: { english: 'Unexpected image host' }, coverImage: { extraLarge: 'https://unexpected.example/image.jpg', large: 'https://s4.anilist.co/fallback.jpg' } },
  ], nextPage: null }));
  const controls = {
    library: { saved: {}, watched: {}, ratings: {}, progress: {}, reading: {}, preferences: {}, history: {}, notifications: {} },
    ready: true, isPending: () => false, problems: {},
  } as unknown as LibraryControls;
  render(<AnimePage query="season=WINTER&year=2026" controls={controls} />);
  const high = await screen.findByText('High resolution anime');
  expect(high.closest('article')?.querySelector('img')?.getAttribute('src')).toBe('https://s4.anilist.co/high.jpg');
  expect(screen.getByText('Older catalog response').closest('article')?.querySelector('img')?.getAttribute('src')).toBe('https://s4.anilist.co/older.jpg');
  expect(screen.getByText('Unexpected image host').closest('article')?.querySelector('img')?.getAttribute('src')).toBe('https://s4.anilist.co/fallback.jpg');
});
