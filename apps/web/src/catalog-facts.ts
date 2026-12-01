import { useEffect, useState } from 'react';
import { request, type CatalogFact, type CatalogRating, type Title } from './catalog';

export function applyCatalogFact(item: Title, fact?: CatalogFact): Title {
  if (!fact) return item;
  return {
    ...item,
    status: fact.status ?? item.status,
    rating: fact.rating ?? item.rating,
    ratingStatus: fact.ratingStatus ?? item.ratingStatus,
    mal: fact.mal ?? item.mal,
  };
}

// Paint existing ratings first, then fill cache misses without holding up posters.
// The facts endpoint accepts at most 20 titles per request.
export async function loadCatalogFacts(
  keys: string[], signal: AbortSignal, onFacts: (facts: Record<string, CatalogFact>) => void,
) {
  const unique = [...new Set(keys)];
  if (!unique.length || signal.aborted) return;
  const { ratings } = await request<{ ratings?: Record<string, CatalogRating> }>(
    `/api/imdb/cached?titles=${unique.join(',')}`, { signal },
  ).catch(() => ({ ratings: undefined }));
  if (signal.aborted) return;
  if (ratings) onFacts(Object.fromEntries(Object.entries(ratings).map(([key, rating]) => [key, { rating }])));
  for (let index = 0; index < unique.length && !signal.aborted; index += 20) {
    const { facts } = await request<{ facts?: Record<string, CatalogFact> }>(
      `/api/catalog/facts?titles=${unique.slice(index, index + 20).join(',')}`, { signal },
    ).catch(() => ({ facts: undefined }));
    if (!signal.aborted && facts) onFacts(facts);
  }
}

export function useCatalogFacts(keys: string) {
  const [facts, setFacts] = useState<Record<string, CatalogFact>>({});
  useEffect(() => {
    if (!keys) return;
    const task = new AbortController();
    const timer = window.setTimeout(() => {
      void loadCatalogFacts(keys.split(','), task.signal, found => {
        setFacts(current => Object.fromEntries([...new Set([...Object.keys(current), ...Object.keys(found)])]
          .map(key => [key, { ...current[key], ...found[key], rating: found[key]?.rating ?? current[key]?.rating }])));
      });
    }, 80);
    return () => { clearTimeout(timer); task.abort(); };
  }, [keys]);
  return facts;
}
