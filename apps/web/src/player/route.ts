import { archiveCatalog, type ArchiveTitle } from '@afterframe/shared/catalog';
import type { Title } from '../catalog';
import { CINESRC_BACKUP_SERVERS, cineSrcServers, type PlayerRoute } from './types';

export const archiveMap = new Map(archiveCatalog.map(entry => [entry.key, entry]));

export function parsePlayerRoute(path: string): PlayerRoute | null {
  const catalogMatch = /^(movie|tv)\/([1-9]\d{0,9})\/(?:(watch)|s(\d{1,4})e([1-9]\d{0,3}))$/.exec(path);
  if (catalogMatch) {
    const [, type, id, watch, season, ep] = catalogMatch;
    if (type === 'movie' && watch) return { kind: 'catalog', type: 'movie', id: Number(id) };
    if (type === 'tv' && season !== undefined && ep !== undefined) {
      return { kind: 'catalog', type: 'tv', id: Number(id), season: Number(season), episode: Number(ep) };
    }
    return null;
  }
  const editionMatch = /^edition\/([\w.-]+)(?:\/(watch)(?:\/([\w-]+))?)?$/.exec(path);
  if (editionMatch) {
    const [, key, watch, episodeKey] = editionMatch;
    return { kind: 'edition', key: decodeURIComponent(key), watch: Boolean(watch), episodeKey: episodeKey ? decodeURIComponent(episodeKey) : undefined };
  }
  return null;
}

export function playerTitleKey(route: PlayerRoute): string {
  if (route.kind === 'catalog') {
    return `player:${route.type}/${route.id}`;
  }
  const mode = route.watch ? 'watch' : 'details';
  return `player:edition/${route.key}/${mode}`;
}

export function archiveToTitle(entry: ArchiveTitle): Title {
  return {
    key: entry.key,
    type: entry.type,
    id: entry.id ?? 0,
    title: entry.title,
    year: entry.year ? String(entry.year) : undefined,
    description: entry.description,
    poster: entry.poster,
    backdrop: entry.backdrop,
    genre: entry.genre,
    archiveId: entry.archiveId,
    duration: entry.duration ?? undefined,
    totalEpisodes: entry.episodes?.length,
  };
}

export function formatClock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(whole / 60);
  const tail = String(whole % 60).padStart(2, '0');
  return mins < 60 ? `${mins}:${tail}` : `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}:${tail}`;
}

const CINESRC_DEMOTION_TTL_MS = 600_000;
const CINESRC_HEALTH_STORAGE_KEY = 'afterframe:cinesrc-health';
const demotedCineServers = new Map<string, number>();
let lastFallbackCineServer: string | null = null;
let hydrated = false;

function pruneDemotedCineServers(now = Date.now()) {
  for (const [serverId, expiresAt] of demotedCineServers) {
    if (expiresAt <= now) demotedCineServers.delete(serverId);
  }
}

function hydrateCineServerMemory(now = Date.now()) {
  if (hydrated || typeof sessionStorage === 'undefined') return;
  hydrated = true;
  try {
    const raw = sessionStorage.getItem(CINESRC_HEALTH_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    if (record.demoted && typeof record.demoted === 'object' && !Array.isArray(record.demoted)) {
      for (const [serverId, expiresAt] of Object.entries(record.demoted as Record<string, unknown>)) {
        if (typeof serverId === 'string' && serverId.length > 0 && serverId.length <= 100
          && typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now) {
          demotedCineServers.set(serverId, expiresAt);
        }
      }
    }
    if (typeof record.fallback === 'string' && record.fallback.length > 0 && record.fallback.length <= 100
      && !demotedCineServers.has(record.fallback)) {
      lastFallbackCineServer = record.fallback;
    }
  } catch {
    // Ignore malformed or restricted sessionStorage
  }
}

function persistCineServerMemory(now = Date.now()) {
  pruneDemotedCineServers(now);
  if (demotedCineServers.size === 0) lastFallbackCineServer = null;
  if (typeof sessionStorage === 'undefined') return;
  try {
    if (demotedCineServers.size === 0 && !lastFallbackCineServer) {
      sessionStorage.removeItem(CINESRC_HEALTH_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(CINESRC_HEALTH_STORAGE_KEY, JSON.stringify({
      demoted: Object.fromEntries(demotedCineServers),
      fallback: lastFallbackCineServer,
    }));
  } catch {
    // Ignore storage quota or security errors
  }
}

export function rememberCineServer(itemKey: string, sourceId: string) {
  if (!sourceId || sourceId.length > 100 || cineSrcServers.get(itemKey) === sourceId) return;
  cineSrcServers.delete(itemKey);
  if (cineSrcServers.size >= 32) {
    const oldest = cineSrcServers.keys().next().value;
    if (oldest) cineSrcServers.delete(oldest);
  }
  cineSrcServers.set(itemKey, sourceId);
}

export function markCineServerDeadlocked(serverId: string) {
  if (!serverId || serverId.length > 100) return;
  hydrateCineServerMemory();
  demotedCineServers.set(serverId, Date.now() + CINESRC_DEMOTION_TTL_MS);
  if (lastFallbackCineServer === serverId) lastFallbackCineServer = null;
  persistCineServerMemory();
}

export function rememberHealthyCineServer(itemKey: string, sourceId: string) {
  if (!sourceId || sourceId.length > 100) return;
  hydrateCineServerMemory();
  rememberCineServer(itemKey, sourceId);
  demotedCineServers.delete(sourceId);
  pruneDemotedCineServers();
  if (demotedCineServers.size > 0) {
    lastFallbackCineServer = sourceId;
  } else {
    lastFallbackCineServer = null;
  }
  persistCineServerMemory();
}

export function getDemotedCineServers(): string[] {
  hydrateCineServerMemory();
  pruneDemotedCineServers();
  return [...demotedCineServers.keys()];
}

export function preferredCineServerFor(itemKey: string): string | undefined {
  hydrateCineServerMemory();
  pruneDemotedCineServers();
  const specific = cineSrcServers.get(itemKey);
  if (specific && !demotedCineServers.has(specific)) return specific;
  if (demotedCineServers.size > 0) {
    if (lastFallbackCineServer && !demotedCineServers.has(lastFallbackCineServer)) {
      return lastFallbackCineServer;
    }
    return CINESRC_BACKUP_SERVERS.find(server => !demotedCineServers.has(server));
  }
  return undefined;
}

export function resetCineServerMemory() {
  cineSrcServers.clear();
  demotedCineServers.clear();
  lastFallbackCineServer = null;
  hydrated = false;
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.removeItem(CINESRC_HEALTH_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
}

export function resolveTmdbEpisodeCoords(
  item: Pick<Title, 'seasons' | 'virtualSeasons'>,
  season?: number,
  episode?: number,
): { season?: number; episode?: number } {
  if (season === undefined || episode === undefined || season <= 1) return { season, episode };
  if (item.virtualSeasons?.length) {
    const match = item.virtualSeasons.find(entry => entry.season === season);
    if (match) {
      const abs = match.start + episode - 1;
      if (match.end == null || abs <= match.end) return { season: 1, episode: abs };
    }
  }
  if (item.seasons?.some(entry => entry.virtual === true)) {
    const byNum = new Map<number, number>();
    for (const entry of item.seasons) {
      if (Number.isSafeInteger(entry.season_number) && Number.isSafeInteger(entry.episode_count) && entry.episode_count > 0) {
        byNum.set(entry.season_number, entry.episode_count);
      }
    }
    let prior = 0;
    for (let s = 1; s < season; s++) {
      const count = byNum.get(s);
      if (!count) return { season, episode };
      prior += count;
    }
    return { season: 1, episode: prior + episode };
  }
  return { season, episode };
}
