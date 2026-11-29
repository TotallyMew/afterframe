import { useEffect, useState } from 'react';
import { request, type Episode } from './catalog';

export interface FillerGuide {
  status: 'available' | 'partial' | 'unavailable';
  episodes: Record<string, boolean>;
  total: number;
  classified: number;
  fillerCount: number;
  source: { name: string; url: string };
}

export function withFillerEpisodes(episodes: Episode[], guide?: FillerGuide): Episode[] {
  if (!guide) return episodes;
  return episodes.map(episode => {
    const filler = guide.episodes[`s${episode.season_number}e${episode.episode_number}`];
    return typeof filler === 'boolean' ? { ...episode, filler } : episode;
  });
}

export function useFillerGuide(id: number | undefined, enabled: boolean) {
  const [result, setResult] = useState<{ id: number; guide?: FillerGuide; failed?: boolean }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled || !id) return;
    const task = new AbortController();
    request<FillerGuide>(`/api/anime/tv/${id}/filler`, { signal: task.signal }).then(guide => {
      if (!guide || !['available', 'partial', 'unavailable'].includes(guide.status) || !guide.episodes || !Number.isSafeInteger(guide.fillerCount)) throw new Error('Invalid filler guide');
      if (!task.signal.aborted) setResult({ id, guide });
    }).catch(() => { if (!task.signal.aborted) setResult({ id, failed: true }); });
    return () => task.abort();
  }, [id, enabled, attempt]);
  const current = result?.id === id ? result : undefined;
  return { guide: enabled ? current?.guide : undefined, loading: enabled && !current,
    retry: () => { setResult(undefined); setAttempt(value => value + 1); } };
}
