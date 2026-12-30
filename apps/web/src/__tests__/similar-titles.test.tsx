import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SimilarTitles } from '../SimilarTitles';
import type { LibraryControls } from '../library';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function openPicker() {
  const saved = Object.fromEntries(Array.from({ length: 60 }, (_, i) => {
    const id = i + 1;
    return [`tv-${id}`, { id, key: `tv-${id}`, type: 'tv', title: `Series ${id}`, added: 100 - id }];
  }));
  const controls = {
    library: { saved, ratings: {}, watched: {}, progress: {}, preferences: {}, history: {} },
    isPending: () => false, problems: {},
  } as unknown as LibraryControls;
  render(<SimilarTitles controls={controls} />);
  const button = screen.getByRole('button', { name: /Find something similar/ });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  return button;
}

it('searches past the first page and retains picks across searches and collapse', () => {
  const toggle = openPicker();
  const search = screen.getByRole('searchbox');
  expect(screen.queryByText('Series 60')).toBeNull();
  fireEvent.change(search, { target: { value: 'series 60' } });
  fireEvent.click(screen.getByText('Series 60'));
  fireEvent.change(search, { target: { value: 'missing' } });
  expect(screen.getByText(/No matching titles/)).toBeTruthy();
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: 'Remove Series 60' }));
  expect(screen.getByText('0 selected')).toBeTruthy();
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('combines votes across batches before ranking and excludes the whole library', async () => {
  const candidate = (id: number, score: number, source: number) => ({
    item: { id, name: `Match ${id}`, media_type: 'tv' }, score, hits: 1,
    sources: [{ key: `tv-${source}`, rank: 21 - score }],
  });
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ candidates: [candidate(80, 20, 2), candidate(81, 1, 4), candidate(60, 20, 3)], failed: 0 }))
    .mockResolvedValueOnce(Response.json({ candidates: [candidate(81, 5, 9)], failed: 0 }));
  const toggle = openPicker();
  for (let i = 1; i <= 10; i++) fireEvent.click(screen.getByText(`Series ${i}`));
  expect(screen.getByText('10 selected')).toBeTruthy();
  fireEvent.click(screen.getByText('Find recommendations'));
  await screen.findByText('Based on your 10 picks');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).seeds.map((item: { id: number }) => item.id)))
    .toEqual([[1, 2, 3, 4, 5, 6, 7, 8], [9, 10]]);
  expect(screen.getAllByRole('article').map(article => within(article).getByText(/Match/).textContent)).toEqual(['Match 81', 'Match 80']);
  expect(screen.getByRole('button', { name: 'Similar to Series 2. Why Match 80?' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Similar to Series 9 +1 more. Why Match 81?' }));
  const explanation = await screen.findByRole('dialog', { name: 'Why Match 81?' });
  expect(within(explanation).getAllByRole('link').map(link => (link as HTMLAnchorElement).pathname)).toEqual(['/tv/9', '/tv/4']);
  fireEvent.click(within(explanation).getByText('Done'));
  fireEvent.click(toggle);
  fireEvent.click(screen.getByText('Clear all'));
  expect(screen.queryByText('Match 81')).toBeNull();
});

it('cancels a pending search when picks change', () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}));
  openPicker();
  fireEvent.click(screen.getByText('Series 1'));
  fireEvent.click(screen.getByText('Find recommendations'));
  fireEvent.click(screen.getByText('Series 2'));
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(screen.getByText('2 selected')).toBeTruthy();
});

it('waits for the rate limit to reset and retries the same picks', async () => {
  vi.useFakeTimers();
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '5' } }))
    .mockResolvedValueOnce(Response.json({ candidates: [], failed: 0 }));
  openPicker();
  fireEvent.click(screen.getByText('Series 1'));
  await act(async () => { fireEvent.click(screen.getByText('Find recommendations')); });
  expect(screen.getByText(/Resuming shortly/)).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0][1]?.body).toBe(fetch.mock.calls[1][1]?.body);
  expect(screen.getByText(/No new matches/)).toBeTruthy();
});
