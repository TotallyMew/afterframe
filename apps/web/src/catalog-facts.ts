import { isAnimeTitle } from '@afterframe/shared/discover';
import { useEffect, useRef, useState } from 'react';
import { movieAvailability, request, today, type CatalogFact, type CatalogRating, type Title } from './catalog';

const factCacheLimit = 500;
const factCache = new Map<string, CatalogFact>();
const settledMalLookups = new Set<string>();

export function clearCatalogFactsCache() {
  factCache.clear();
  settledMalLookups.clear();
}

function readCachedFact(cardKey: string): CatalogFact | undefined {
  const existing = factCache.get(cardKey);
  if (!existing) return undefined;
  factCache.delete(cardKey);
  factCache.set(cardKey, existing);
  return existing;
}

function writeCachedFact(cardKey: string, fact: CatalogFact) {
  if (fact.ratingStatus === 'unavailable' && !fact.rating) return;
  const merged: CatalogFact = { ...factCache.get(cardKey), ...fact, rating: fact.rating ?? factCache.get(cardKey)?.rating };
  factCache.delete(cardKey);
  if (factCache.size >= factCacheLimit) {
    const oldest = factCache.keys().next().value;
    if (oldest) {
      factCache.delete(oldest);
      settledMalLookups.delete(oldest);
    }
  }
  factCache.set(cardKey, merged);
}

export function applyCatalogFact(item: Title, fact?: CatalogFact): Title {
  if (!fact) return item;
  return {
    ...item,
    status: fact.status ?? item.status,
    homeReleaseDate: fact.homeReleaseDate !== undefined ? fact.homeReleaseDate : item.homeReleaseDate,
    rating: fact.rating ?? item.rating,
    ratingStatus: fact.ratingStatus ?? item.ratingStatus,
    mal: fact.mal ?? item.mal,
  };
}

type FactCandidate = Pick<Title, 'key' | 'type' | 'date' | 'status' | 'homeReleaseDate' | 'genreIds' | 'originalLanguage' | 'originCountries' | 'mal'>;

export function needsLiveCatalogFact(item: FactCandidate | undefined, cached?: CatalogFact): boolean {
  if (!cached?.rating && cached?.ratingStatus !== 'unrated') return true;
  if (!item) return false;
  if (isAnimeTitle(item) && cached.mal == null && item.mal == null && !settledMalLookups.has(item.key)) return true;
  if (item.type === 'movie' && !cached.status && !item.status && (!item.date || item.date > today())) return true;
  if (item.type === 'movie' && cached.homeReleaseDate === undefined && item.homeReleaseDate === undefined && movieAvailability(item) === 'theatrical') return true;
  return false;
}

function mergeCachedEndpointResponse(
  ratings?: Record<string, CatalogRating>,
  facts?: Record<string, CatalogFact>,
): Record<string, CatalogFact> {
  const merged: Record<string, CatalogFact> = {};
  if (ratings) {
    for (const [key, rating] of Object.entries(ratings)) {
      merged[key] = { rating };
    }
  }
  if (facts) {
    for (const [key, fact] of Object.entries(facts)) {
      merged[key] = { ...merged[key], ...fact, rating: fact.rating ?? merged[key]?.rating };
    }
  }
  return merged;
}

// Paint session-cached and server-cached ratings first, then fetch live facts
// only for titles still missing ratings, MAL scores, or unreleased movie status.
// The facts endpoint accepts at most 20 titles per request.
export async function loadCatalogFacts(
  keys: string[],
  signal: AbortSignal,
  onFacts: (facts: Record<string, CatalogFact>) => void,
  items?: readonly FactCandidate[],
) {
  const unique = [...new Set(keys)];
  if (!unique.length || signal.aborted) return;

  const itemByCardKey = items ? new Map(items.map(item => [item.key, item])) : null;
  const sessionHits: Record<string, CatalogFact> = {};
  const uncached: string[] = [];

  for (const key of unique) {
    const cardKey = key.replace(':', '-');
    const cached = readCachedFact(cardKey);
    if (cached) {
      sessionHits[cardKey] = cached;
      if (!needsLiveCatalogFact(itemByCardKey?.get(cardKey), cached)) continue;
    }
    uncached.push(key);
  }
  if (Object.keys(sessionHits).length) onFacts(sessionHits);
  if (!uncached.length || signal.aborted) return;

  const response = await request<{ ratings?: Record<string, CatalogRating>; facts?: Record<string, CatalogFact> }>(
    `/api/imdb/cached?titles=${uncached.join(',')}`, { signal },
  ).catch(() => ({ ratings: undefined, facts: undefined }));
  if (signal.aborted) return;

  const fromCached = mergeCachedEndpointResponse(response.ratings, response.facts);
  if (Object.keys(fromCached).length) onFacts(fromCached);

  const needsLive: string[] = [];
  for (const key of uncached) {
    const cardKey = key.replace(':', '-');
    const fact = fromCached[cardKey] ?? sessionHits[cardKey];
    if (needsLiveCatalogFact(itemByCardKey?.get(cardKey), fact)) {
      needsLive.push(key);
    } else if (fact) {
      writeCachedFact(cardKey, fact);
    }
  }
  if (!needsLive.length || signal.aborted) return;

  const batches: string[][] = [];
  for (let index = 0; index < needsLive.length; index += 20) {
    batches.push(needsLive.slice(index, index + 20));
  }

  let cursor = 0;
  const worker = async () => {
    while (cursor < batches.length && !signal.aborted) {
      const batch = batches[cursor++];
      const { facts } = await request<{ facts?: Record<string, CatalogFact> }>(
        `/api/catalog/facts?titles=${batch.join(',')}`, { signal },
      ).catch(() => ({ facts: undefined }));
      if (!signal.aborted && facts) {
        for (const [cardKey, fact] of Object.entries(facts)) {
          writeCachedFact(cardKey, fact);
          if (factCache.has(cardKey)) settledMalLookups.add(cardKey);
        }
        onFacts(facts);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, batches.length) }, worker));
}

export function useCatalogFacts(keys: string, items?: readonly FactCandidate[]) {
  const [facts, setFacts] = useState<Record<string, CatalogFact>>({});
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    if (!keys) return;
    const task = new AbortController();
    const timer = window.setTimeout(() => {
      void loadCatalogFacts(keys.split(','), task.signal, found => {
        setFacts(current => Object.fromEntries([...new Set([...Object.keys(current), ...Object.keys(found)])]
          .map(key => [key, { ...current[key], ...found[key], rating: found[key]?.rating ?? current[key]?.rating }])));
      }, itemsRef.current);
    }, 80);
    return () => { clearTimeout(timer); task.abort(); };
  }, [keys]);
  return facts;
}
