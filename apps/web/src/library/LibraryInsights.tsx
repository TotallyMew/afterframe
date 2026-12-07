import { useMemo, useState } from 'react';
import { webHref } from '../catalog';
import { ActionLink } from '../components';
import { EmptyState } from '../EmptyState';
import { computeLibraryStats, effectiveWatchStatus, savedRating, type Library } from '../library';

export interface InsightsSummary {
  scoreDistribution: { score: number; count: number }[];
  topGenres: { genre: string; count: number }[];
  topDecades: { decade: string; count: number }[];
  monthlyActivity: { key: string; label: string; count: number }[];
  availableYears: number[];
  yearReview: {
    year: number;
    completedCount: number;
    episodesWatched: number;
    hoursWatched: number;
    hoursRead: number;
    topRated: { title: string; score: number } | null;
    favoriteGenre: string | null;
  };
}

const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'short' });

export function computeLibraryInsights(library: Library, mode: 'video' | 'reading', selectedYear: number, now = Date.now()): InsightsSummary {
  const scoreCounts = new Map<number, number>();
  for (let s = 1; s <= 10; s++) scoreCounts.set(s, 0);

  for (const [key, entry] of Object.entries(library.ratings)) {
    if (key.includes('/')) continue;
    if (mode === 'reading' ? entry.item.type !== 'comic' : entry.item.type === 'comic') continue;
    const val = Math.max(1, Math.min(10, Math.round(savedRating(entry))));
    scoreCounts.set(val, (scoreCounts.get(val) ?? 0) + 1);
  }

  const genreCounts = new Map<string, number>();
  const decadeCounts = new Map<string, number>();
  const years = new Set<number>([new Date(now).getFullYear()]);

  for (const item of Object.values(library.saved)) {
    if (mode === 'reading' ? item.type !== 'comic' : item.type === 'comic') continue;
    if (item.type !== 'comic' && item.genre) {
      genreCounts.set(item.genre, (genreCounts.get(item.genre) ?? 0) + 1);
    } else if (item.type === 'comic' && item.format) {
      const label = item.format[0].toUpperCase() + item.format.slice(1);
      genreCounts.set(label, (genreCounts.get(label) ?? 0) + 1);
    }
    const y = Number(item.year);
    if (Number.isInteger(y) && y >= 1920 && y <= 2100) {
      const decade = `${Math.floor(y / 10) * 10}s`;
      decadeCounts.set(decade, (decadeCounts.get(decade) ?? 0) + 1);
    }
    const ts = item.completedAt ?? item.updated ?? item.added;
    if (Number.isFinite(ts) && ts > 0) years.add(new Date(ts).getFullYear());
  }

  // Last 12 months activity
  const anchor = new Date(now);
  const monthBuckets = new Map<string, { key: string; label: string; count: number }>();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(anchor.getFullYear(), anchor.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    monthBuckets.set(key, { key, label: monthFmt.format(d), count: 0 });
  }

  const recordActivity = (ts: number) => {
    if (!Number.isFinite(ts) || ts <= 0) return;
    const d = new Date(ts);
    years.add(d.getFullYear());
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const bucket = monthBuckets.get(key);
    if (bucket) bucket.count++;
  };

  let yearWatchSeconds = 0;
  let yearEpisodes = 0;
  for (const entry of Object.values(library.history)) {
    recordActivity(entry.updated);
    if (new Date(entry.updated).getFullYear() === selectedYear) {
      yearWatchSeconds += Math.min(entry.duration || 0, Math.max(0, entry.coverage || entry.time || 0));
      if (entry.completed && entry.mediaKey.includes('/')) yearEpisodes++;
    }
  }
  for (const [key, entry] of Object.entries(library.watched)) {
    recordActivity(entry.updated);
    if (new Date(entry.updated).getFullYear() === selectedYear && key.includes('/')) {
      yearEpisodes++;
    }
  }
  let yearReadSeconds = 0;
  for (const entry of Object.values(library.reading)) {
    recordActivity(entry.updated);
    if (new Date(entry.updated).getFullYear() === selectedYear && entry.readSeconds) {
      yearReadSeconds += entry.readSeconds;
    }
  }

  let completedCount = 0;
  const yearGenres = new Map<string, number>();
  let topRated: { title: string; score: number } | null = null;
  for (const item of Object.values(library.saved)) {
    const ts = item.completedAt ?? item.updated ?? item.added;
    if (new Date(ts).getFullYear() !== selectedYear) continue;
    if (effectiveWatchStatus(item, library) === 'completed') {
      completedCount++;
      if (item.type !== 'comic' && item.genre) {
        yearGenres.set(item.genre, (yearGenres.get(item.genre) ?? 0) + 1);
      }
    }
    const score = savedRating(library.ratings[item.key]);
    if (score > 0 && (!topRated || score > topRated.score)) {
      topRated = { title: item.title, score };
    }
  }

  const favoriteGenre = [...yearGenres.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  return {
    scoreDistribution: Array.from({ length: 10 }, (_, idx) => ({ score: idx + 1, count: scoreCounts.get(idx + 1) ?? 0 })),
    topGenres: [...genreCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([genre, count]) => ({ genre, count })),
    topDecades: [...decadeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([decade, count]) => ({ decade, count })),
    monthlyActivity: [...monthBuckets.values()],
    availableYears: [...years].sort((a, b) => b - a).slice(0, 6),
    yearReview: {
      year: selectedYear,
      completedCount,
      episodesWatched: yearEpisodes,
      hoursWatched: Math.round((yearWatchSeconds / 3600) * 10) / 10,
      hoursRead: Math.round((yearReadSeconds / 3600) * 10) / 10,
      topRated,
      favoriteGenre,
    },
  };
}

export function LibraryInsights({
  library,
  mode: initialMode,
  standalone = false,
}: Readonly<{
  library: Library;
  mode: 'video' | 'reading';
  standalone?: boolean;
}>) {
  const [open, setOpen] = useState(standalone);
  const [mode, setMode] = useState<'video' | 'reading'>(initialMode);
  const [selectedYear, setSelectedYear] = useState(() => new Date().getFullYear());
  const effectiveMode = standalone ? mode : initialMode;
  const insights = useMemo(() => computeLibraryInsights(library, effectiveMode, selectedYear), [library, effectiveMode, selectedYear]);
  const videoStats = useMemo(() => computeLibraryStats(library, 'video', ''), [library]);
  const readStats = useMemo(() => computeLibraryStats(library, 'reading', ''), [library]);

  const totalItems = Object.keys(library.saved).length;
  if (!totalItems) {
    if (!standalone) return null;
    return (
      <div className="af-lib-section">
        <EmptyState
          icon="film"
          title="No insights yet"
          description="Save, watch, or rate movies, series, anime, and manga to populate your Year in Review and activity charts."
          actions={<ActionLink href={webHref('movies')} primary>Browse catalog</ActionLink>}
        />
      </div>
    );
  }

  const maxScoreCount = Math.max(1, ...insights.scoreDistribution.map(d => d.count));
  const maxMonthCount = Math.max(1, ...insights.monthlyActivity.map(m => m.count));
  const peakScore = insights.scoreDistribution.reduce((best, cur) => (cur.count > best.count ? cur : best), { score: 0, count: 0 });
  const peakMonth = insights.monthlyActivity.reduce((best, cur) => (cur.count > best.count ? cur : best), { key: '', label: '', count: 0 });
  const expanded = standalone || open;

  return (
    <section className={`af-insights-wrap ${standalone ? 'af-lib-section' : ''}`} aria-label="Library insights and Year in Review">
      {standalone ? (
        <div className="af-insight-head">
          <fieldset className="af-filters" aria-label="Insights scope">
            <button type="button" aria-pressed={mode === 'video'} onClick={() => setMode('video')}>Movies, TV &amp; Anime</button>
            <button type="button" aria-pressed={mode === 'reading'} onClick={() => setMode('reading')}>Manga</button>
          </fieldset>
        </div>
      ) : (
        <button
          type="button"
          className="af-insights-toggle"
          aria-expanded={open}
          onClick={() => setOpen(v => !v)}
        >
          <span>Deeper Insights &amp; Year in Review</span>
          <span className="af-meta">{open ? 'Hide charts' : 'Show charts & wrap-up'}</span>
        </button>
      )}

      {expanded && (
        <div className="af-insights-grid">
          <article className="af-insight-card af-yir-card">
            <div className="af-insight-head">
              <h3>{selectedYear} Year in Review</h3>
              <div className="af-pacing-pills">
                {insights.availableYears.map(y => (
                  <button
                    key={y}
                    type="button"
                    className={`af-pacing-pill ${selectedYear === y ? 'is-active' : ''}`}
                    aria-pressed={selectedYear === y}
                    onClick={() => setSelectedYear(y)}
                  >
                    {y}
                  </button>
                ))}
              </div>
            </div>
            <dl className="af-lineup-metrics">
              <div><dt>Completed</dt><dd>{insights.yearReview.completedCount}</dd></div>
              <div><dt>Hours watched</dt><dd>{insights.yearReview.hoursWatched} hr</dd></div>
              <div><dt>Hours read</dt><dd>{insights.yearReview.hoursRead} hr</dd></div>
              <div><dt>All-time watch</dt><dd>{(videoStats.days * 24).toFixed(1)} hr</dd></div>
              <div><dt>All-time read</dt><dd>{readStats.readingHours.toFixed(1)} hr</dd></div>
              {insights.yearReview.favoriteGenre && <div><dt>Top genre</dt><dd>{insights.yearReview.favoriteGenre}</dd></div>}
              {insights.yearReview.topRated && (
                <div><dt>Highest rated</dt><dd>{insights.yearReview.topRated.title} ({insights.yearReview.topRated.score}/10)</dd></div>
              )}
            </dl>
          </article>

          <article className="af-insight-card">
            <h3>Score distribution (1–10)</h3>
            <div className="af-bar-chart" role="img" aria-label="Personal rating distribution from 1 to 10">
              {insights.scoreDistribution.map(({ score, count }) => (
                <div className="af-bar-col" key={score} title={`${score}/10: ${count}`}>
                  <span className="af-bar-count af-tabular">{count || ''}</span>
                  <div className="af-bar-track">
                    <span
                      className={`af-bar-fill ${count > 0 && score === peakScore.score ? 'is-peak' : ''}`}
                      style={{ height: `${Math.round((count / maxScoreCount) * 100)}%` }}
                    />
                  </div>
                  <span className="af-bar-label af-tabular">{score}</span>
                </div>
              ))}
            </div>
          </article>

          <article className="af-insight-card">
            <h3>12-month activity</h3>
            <div className="af-bar-chart" role="img" aria-label="Monthly watch and read activity over the last 12 months">
              {insights.monthlyActivity.map(({ key, label, count }) => (
                <div className="af-bar-col" key={key} title={`${label}: ${count} events`}>
                  <span className="af-bar-count af-tabular">{count || ''}</span>
                  <div className="af-bar-track">
                    <span
                      className={`af-bar-fill ${count > 0 && key === peakMonth.key ? 'is-peak' : ''}`}
                      style={{ height: `${Math.round((count / maxMonthCount) * 100)}%` }}
                    />
                  </div>
                  <span className="af-bar-label">
                    <span className="af-bar-label-full">{label}</span>
                    <span className="af-bar-label-short" aria-hidden="true">{label.slice(0, 1)}</span>
                  </span>
                </div>
              ))}
            </div>
          </article>

          {(insights.topGenres.length > 0 || insights.topDecades.length > 0) && (
            <article className="af-insight-card">
              <h3>Top genres &amp; decades</h3>
              {insights.topGenres.length > 0 && (
                <div className="af-seed-chips">
                  {insights.topGenres.map(({ genre, count }) => (
                    <span key={genre} className="af-insight-chip">{genre} <span className="af-tabular">{count}</span></span>
                  ))}
                </div>
              )}
              {insights.topDecades.length > 0 && (
                <div className="af-seed-chips af-insight-decades">
                  {insights.topDecades.map(({ decade, count }) => (
                    <span key={decade} className="af-insight-chip">{decade} <span className="af-tabular">{count}</span></span>
                  ))}
                </div>
              )}
            </article>
          )}
        </div>
      )}
    </section>
  );
}
