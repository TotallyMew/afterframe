import { useMemo, useState } from 'react';
import { computeLibraryStats, readingStatuses, watchStatuses, type Library, type WatchStatus } from '../library';
import { COMPACT_BROWSE_QUERY, useMediaQuery } from '../UiControls';

const statusOrder: readonly WatchStatus[] = ['watching', 'completed', 'hold', 'dropped', 'planned'];
const videoScopes = [
  ['', 'All'],
  ['movie', 'Movies'],
  ['tv', 'TV Shows'],
  ['anime', 'Anime'],
] as const;

function formatReadingDuration(seconds: number): string {
  if (seconds < 60) return '0 min';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = seconds / 3600;
  return `${hours >= 10 ? hours.toFixed(0) : hours.toFixed(1)} hr`;
}

export function LibraryStats({
  library,
  mode,
  mediaType = '',
  activeStatus,
  onSelectStatus,
  onSelectType,
}: Readonly<{
  library: Library;
  mode: 'video' | 'reading';
  mediaType?: '' | 'movie' | 'tv' | 'anime';
  activeStatus: string;
  onSelectStatus: (status: WatchStatus | '') => void;
  onSelectType?: (type: '' | 'movie' | 'tv' | 'anime') => void;
}>) {
  const isCompact = useMediaQuery(COMPACT_BROWSE_QUERY);
  const [expanded, setExpanded] = useState(false);
  const showDetails = !isCompact || expanded;

  const overall = useMemo(() => computeLibraryStats(library, mode, ''), [library, mode]);
  const stats = useMemo(
    () => (mediaType ? computeLibraryStats(library, mode, mediaType) : overall),
    [library, mode, mediaType, overall],
  );
  if (!overall.totalEntries && !overall.episodes && !overall.ratedCount && !overall.activeReads) return null;

  const labels = mode === 'reading' ? readingStatuses : watchStatuses;
  const barTotal = Math.max(1, stats.totalEntries);
  const barSummary = statusOrder
    .filter(status => stats.counts[status] > 0)
    .map(status => `${stats.counts[status]} ${labels[status]}`)
    .join(', ');

  return (
    <section className={`af-lib-stats ${showDetails ? 'is-expanded' : 'is-collapsed'}`} aria-label={mode === 'reading' ? 'Reading statistics' : 'Library statistics'}>
      {showDetails && mode === 'video' && onSelectType && (
        <fieldset className="af-lib-stats-scope" aria-label="Filter statistics by media type">
          {videoScopes.map(([value, label]) => (
            <button
              key={value || 'all'}
              type="button"
              className={`af-stats-scope-btn ${mediaType === value ? 'is-active' : ''}`}
              aria-pressed={mediaType === value}
              onClick={() => onSelectType(value)}
            >
              {label}
            </button>
          ))}
        </fieldset>
      )}

      <div className="af-lib-stats-top">
        {mode === 'video' ? (
          <div className="af-lib-stat-headline">
            <span className="af-lib-stat-label">Days:</span>
            <strong className="af-lib-stat-value">{stats.days.toFixed(1)}</strong>
          </div>
        ) : (
          <div className="af-lib-stat-headline">
            <span className="af-lib-stat-label">Reading time:</span>
            <strong className="af-lib-stat-value">
              {stats.readingSeconds > 0 ? formatReadingDuration(stats.readingSeconds) : `${stats.activeReads.toLocaleString()} active`}
            </strong>
          </div>
        )}
        <div className="af-lib-stat-headline">
          <span className="af-lib-stat-label">Mean Score:</span>
          <strong className="af-lib-stat-value">{stats.meanScore !== null ? stats.meanScore.toFixed(2) : '—'}</strong>
        </div>
        {isCompact && (
          <button
            type="button"
            className="af-text-link af-lib-stats-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(current => !current)}
          >
            {expanded ? 'Hide stats' : `${stats.totalEntries.toLocaleString()} titles · Details`}
          </button>
        )}
      </div>

      <div
        className={`af-lib-bar ${activeStatus ? 'has-selection' : ''}`}
        role="img"
        aria-label={barSummary ? `Status distribution: ${barSummary}` : 'Status distribution bar'}
      >
        {statusOrder.map(status => {
          const count = stats.counts[status];
          if (!count) return null;
          const pct = (count / barTotal) * 100;
          return (
            <span
              key={status}
              className={`af-lib-bar-seg is-${status} ${activeStatus === status ? 'is-active' : ''}`}
              style={{ width: `${pct}%` }}
              title={`${labels[status]}: ${count}`}
              aria-hidden="true"
            />
          );
        })}
      </div>

      {showDetails && <div className="af-lib-stats-body">
        <ul className="af-lib-legend" aria-label="Status breakdown">
          {statusOrder.map(status => {
            const count = stats.counts[status];
            const selected = activeStatus === status;
            return (
              <li key={status}>
                <button
                  type="button"
                  className={`af-lib-legend-btn ${selected ? 'is-active' : ''}`}
                  aria-pressed={selected}
                  onClick={() => onSelectStatus(selected ? '' : status)}
                >
                  <span className={`af-status-dot is-${status}`} aria-hidden="true" />
                  <span className="af-lib-legend-name">{labels[status]}</span>
                  <span className="af-lib-legend-count">{count.toLocaleString()}</span>
                </button>
              </li>
            );
          })}
        </ul>

        <dl className="af-lib-totals">
          <div>
            <dt>Total Entries</dt>
            <dd>{stats.totalEntries.toLocaleString()}</dd>
          </div>
          {mode === 'video' ? (
            <>
              <div>
                <dt>Rewatched</dt>
                <dd>{stats.rewatched.toLocaleString()}</dd>
              </div>
              {mediaType === 'movie' ? (
                <div>
                  <dt>Completed</dt>
                  <dd>{stats.counts.completed.toLocaleString()}</dd>
                </div>
              ) : (
                <div>
                  <dt>Episodes</dt>
                  <dd>{stats.episodes.toLocaleString()}</dd>
                </div>
              )}
            </>
          ) : (
            <>
              <div>
                <dt>Chapters read</dt>
                <dd>{stats.chaptersRead.toLocaleString()}</dd>
              </div>
              <div>
                <dt>{stats.avgMinutesPerChapter ? 'Avg pace' : 'Completed'}</dt>
                <dd>{stats.avgMinutesPerChapter ? `~${stats.avgMinutesPerChapter} min/ch` : stats.counts.completed.toLocaleString()}</dd>
              </div>
            </>
          )}
        </dl>
      </div>}
    </section>
  );
}
