export type WhatsNewTag = 'New' | 'Library' | 'Discovery' | 'Manga' | 'Player' | 'Schedule';

export interface WhatsNewItem {
  id: string;
  tag: WhatsNewTag;
  title: string;
  summary: string;
  href?: string;
  actionLabel?: string;
}

export interface WhatsNewRelease {
  id: string;
  date: string;
  label: string;
  headline: string;
  items: readonly WhatsNewItem[];
}

export const WHATS_NEW_RELEASES: readonly WhatsNewRelease[] = [
  {
    id: '2026-12-full-release',
    date: 'Release 2.5',
    label: 'Latest',
    headline: 'Living-room mode, Watch Party, smart library, and cross-media discovery',
    items: [
      {
        id: 'watch-party',
        tag: 'Player',
        title: 'Watch Party rooms & synced lobby',
        summary: 'Create a 6-character Watch Party room first, invite friends to the lobby, pick any movie or episode together, and stay automatically synced with live side-panel chat and reactions.',
        href: 'party',
        actionLabel: 'Open Watch Party',
      },
      {
        id: 'couch-remote-screensaver',
        tag: 'New',
        title: 'TV & Remote, Phone Remote & Ambient Screensaver',
        summary: 'Screen sizing and directional navigation adapt automatically. Pair your phone with a 6-character pairing code for mobile search and remote control, and showcase your library on an idle screensaver.',
        href: 'tv-remote',
        actionLabel: 'Open TV & Remote',
      },
      {
        id: 'up-next-manga-notifs',
        tag: 'Library',
        title: 'Unified Up Next queue & Manga chapter notifications',
        summary: 'See your next unwatched episode and next unread manga chapter together on Home — bubbling newly aired episodes and newly released manga chapters to the top.',
        href: 'home',
        actionLabel: 'Go to Home',
      },
      {
        id: 'offline-manga-autocache',
        tag: 'Manga',
        title: 'Offline chapter caching & Smart Auto-Cache',
        summary: 'Cache chapters directly into browser storage for offline reading, or enable Smart Auto-Cache in Settings to automatically keep the next 3, 5, or 10 chapters ready.',
        href: 'comics',
        actionLabel: 'Browse Manga',
      },
      {
        id: 'notes-rewatches-ranked-smart',
        tag: 'Library',
        title: 'Personal Notes, Rewatch Runs, Ranked Lists, Smart Folders & Insights',
        summary: 'Write spoiler-tagged micro-reviews, start fresh Rewatch runs without wiping history, build ranked #1–#N lists with PNG poster strip exports, calibrate scores Head-to-Head, create rule-based Smart Folders, and view Year in Review charts.',
        href: 'insights',
        actionLabel: 'Open Library Insights',
      },
      {
        id: 'universe-handoff-lineup',
        tag: 'Discovery',
        title: 'Collections, Anime → Manga Handoff, Episode Ratings & Seasonal Tracking',
        summary: 'Track movie collections and franchise watch orders, jump straight from finished anime to the source manga, rate individual episodes on the heatmap, seed focused For You shelves from folders, and filter Seasonal Anime by what is in your library.',
        href: 'anime',
        actionLabel: 'Open Seasonal Anime',
      },
      {
        id: 'pick-pacing-cast-reading',
        tag: 'Discovery',
        title: 'Pick for Me, Binge Estimator, Clickable Cast/Studios & Reading Stats',
        summary: 'Roll a random watch or read pick in Library, check remaining runtime and finish dates on series and manga, click any actor, director, or studio for filmographies with your library affinity, and auto-sync manga reading status.',
        href: 'movies',
        actionLabel: 'Explore Catalog',
      },
    ],
  },
  {
    id: '2026-11-playback-schedules',
    date: 'Release 2.4',
    label: 'Earlier',
    headline: 'Playback resilience, schedules, and MAL imports',
    items: [
      {
        id: 'aniflow-drift',
        tag: 'Player',
        title: 'AniFlow fallback & per-track subtitle drift sync',
        summary: 'Automatic fallback to AniFlow on stream stalls or errors while keeping playback position, plus fine-grained progressive subtitle timing sync.',
      },
      {
        id: 'weekly-schedules',
        tag: 'Schedule',
        title: 'Weekly Anime & TV airing boards',
        summary: 'Seven-day episode grids with local broadcast times, countdowns, Library-only filtering, and verified episode tracking.',
        href: 'anime?view=schedule',
        actionLabel: 'Open schedule',
      },
      {
        id: 'mal-import',
        tag: 'Library',
        title: 'MyAnimeList export importer',
        summary: 'Import .xml and .xml.gz anime lists with verified catalog matching, season merging, and score/progress review before saving.',
        href: 'watchlist',
        actionLabel: 'Open Library',
      },
      {
        id: 'filler-skip',
        tag: 'Player',
        title: 'Verified anime filler skipping & official IMDb scores',
        summary: 'Automatically skip confirmed anime filler episodes during playback and enjoy faster, broader IMDb scores backed by the official ratings dataset.',
      },
    ],
  },
] as const;

export const LATEST_WHATS_NEW_ID = WHATS_NEW_RELEASES[0].id;
const seenStorageKey = 'afterframe.whatsNewSeen';

export function readSeenWhatsNewId(): string {
  try {
    return localStorage.getItem(seenStorageKey) || '';
  } catch {
    return '';
  }
}

export function hasUnseenWhatsNew(): boolean {
  return readSeenWhatsNewId() !== LATEST_WHATS_NEW_ID;
}

export function markWhatsNewSeen(): void {
  try {
    localStorage.setItem(seenStorageKey, LATEST_WHATS_NEW_ID);
  } catch {
    /* Storage is optional. */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('afterframe-whats-new-seen'));
  }
}
