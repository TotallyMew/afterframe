import { formatDate, type Title } from '../catalog';
import { Icon } from '../components';
import { effectiveWatchStatus, type LibraryControls } from '../library';

export function RewatchCard({
  item,
  totalEpisodes,
  controls,
}: Readonly<{
  item: Title;
  totalEpisodes?: number;
  controls: LibraryControls;
}>) {
  const saved = controls.library.saved[item.key];
  const status = saved ? effectiveWatchStatus(saved, controls.library) : (controls.library.watched[item.key] ? 'completed' : null);
  const record = controls.library.rewatches?.[item.key];
  const activeRun = record?.activeRun;
  const pending = controls.isPending(`rewatch/${item.key}`);

  if (status !== 'completed' && !record) return null;

  return (
    <section className="af-rewatch-card" aria-label="Rewatch runs">
      <div className="af-rewatch-copy">
        <div className="af-rewatch-head">
          <strong>
            {activeRun
              ? `Rewatch #${activeRun.runNumber} in progress`
              : (record?.count ? `Rewatched ${record.count} ${record.count === 1 ? 'time' : 'times'}` : 'Ready for a rewatch?')}
          </strong>
          {activeRun && item.type === 'tv' && totalEpisodes && totalEpisodes > 0 && (
            <span className="af-meta af-tabular">
              {activeRun.episodes.length} / {totalEpisodes} eps
            </span>
          )}
        </div>
        {activeRun ? (
          <p className="af-meta">
            Started {formatDate(new Date(activeRun.startedAt).toISOString())} · Your original completion history stays intact.
          </p>
        ) : (
          <p className="af-meta">
            {record?.history.length
              ? `Last rewatch finished ${formatDate(new Date(record.history.at(-1)!.completedAt).toISOString())}.`
              : 'Start a fresh progress track without erasing your original watch dates.'}
          </p>
        )}
      </div>

      <div className="af-actions">
        {activeRun ? (
          <>
            <button
              type="button"
              className="af-button af-primary af-control-compact"
              disabled={!controls.ready || pending}
              onClick={() => void controls.finishRewatch(item, false)}
            >
              <Icon name="check" size="sm" />
              <span>Finish rewatch #{activeRun.runNumber}</span>
            </button>
            <button
              type="button"
              className="af-text-link"
              disabled={!controls.ready || pending}
              onClick={() => void controls.finishRewatch(item, true)}
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            className="af-button af-secondary af-control-compact"
            disabled={!controls.ready || pending}
            onClick={() => void controls.startRewatch(item)}
          >
            <Icon name="play" size="sm" />
            <span>Start rewatch #{(record?.count ?? 0) + 2}</span>
          </button>
        )}
      </div>
    </section>
  );
}
