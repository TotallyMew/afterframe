import { Dialog } from '@base-ui/react/dialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import { comicCover, type Comic, type Title } from '../catalog';
import { Artwork, Icon } from '../components';
import { savedRating, type Library, type SavedTitle } from '../library';
import { ModalToastHost } from '../Toast';

export interface ComparisonCandidate {
  key: string;
  title: string;
  poster?: string;
  isComic?: boolean;
  score: number;
}

export interface BinaryRankState {
  low: number;
  high: number;
  steps: number;
}

export function createBinaryRankState(length: number): BinaryRankState {
  return { low: 0, high: length, steps: 0 };
}

export function currentPivotIndex(state: BinaryRankState): number {
  return Math.floor((state.low + state.high) / 2);
}

/**
 * List is sorted best-first (index 0 = highest rated / rank #1).
 * If subject wins against pivot, subject belongs before pivot (high = mid).
 * If pivot wins, subject belongs after pivot (low = mid + 1).
 */
export function advanceComparison(state: BinaryRankState, subjectWon: boolean): BinaryRankState {
  const mid = currentPivotIndex(state);
  return subjectWon
    ? { low: state.low, high: mid, steps: state.steps + 1 }
    : { low: mid + 1, high: state.high, steps: state.steps + 1 };
}

export function suggestScoreAtPosition(sortedBestFirst: readonly ComparisonCandidate[], insertIndex: number): number {
  if (!sortedBestFirst.length) return 7;
  const above = insertIndex > 0 ? sortedBestFirst[insertIndex - 1] : null;
  const below = insertIndex < sortedBestFirst.length ? sortedBestFirst[insertIndex] : null;
  if (above && below) return Math.max(1, Math.min(10, Math.round((above.score + below.score) / 2)));
  if (above) return Math.max(1, Math.min(10, above.score - 1));
  if (below) return Math.max(1, Math.min(10, below.score + 1));
  return 7;
}

export function HeadToHeadModal({
  open,
  onOpenChange,
  subject,
  candidates,
  mode,
  onConfirmScore,
  onConfirmRank,
}: Readonly<{
  open: boolean;
  onOpenChange: (next: boolean) => void;
  subject: { key: string; title: string; poster?: string; isComic?: boolean };
  candidates: readonly ComparisonCandidate[];
  mode: 'rate' | 'rank';
  onConfirmScore?: (score: number) => void;
  onConfirmRank?: (insertIndex: number) => void;
}>) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const pool = useMemo(
    () => candidates.filter(entry => entry.key !== subject.key),
    [candidates, subject.key],
  );
  const [state, setState] = useState<BinaryRankState>(() => createBinaryRankState(pool.length));

  useEffect(() => {
    if (open) setState(createBinaryRankState(pool.length));
  }, [open, subject.key, pool.length]);

  const done = state.low >= state.high || pool.length === 0;
  const pivot = !done ? pool[currentPivotIndex(state)] : null;
  const suggestedScore = suggestScoreAtPosition(pool, state.low);
  const suggestedRank = state.low + 1;

  function handleOpenChange(next: boolean) {
    if (next) setState(createBinaryRankState(pool.length));
    onOpenChange(next);
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="af-scrim" />
        <Dialog.Popup className="af-modal af-modal-structured af-h2h-modal" initialFocus={closeRef}>
          <header className="af-settings-header">
            <div>
              <Dialog.Title>{mode === 'rank' ? 'Head-to-Head Rank Helper' : 'Calibrate your rating'}</Dialog.Title>
              <p className="af-meta">
                {done
                  ? 'Comparison complete.'
                  : `Step ${state.steps + 1} · Pick which one you enjoyed more`}
              </p>
            </div>
            <Dialog.Close ref={closeRef} className="af-icon-button" aria-label="Close comparison">
              <Icon name="close" />
            </Dialog.Close>
          </header>

          <div className="af-h2h-body">
            {pool.length === 0 ? (
              <p className="af-meta">Rate or add at least one other title first to compare head-to-head.</p>
            ) : !done && pivot ? (
              <div className="af-h2h-arena">
                <button
                  type="button"
                  className="af-h2h-choice"
                  onClick={() => setState(prev => advanceComparison(prev, true))}
                >
                  <div className="af-h2h-poster">
                    <Artwork
                      src={subject.isComic ? comicCover(subject.poster) : subject.poster}
                      alt={subject.title}
                      fallback={<span className="af-placeholder">{subject.title}</span>}
                    />
                  </div>
                  <strong>{subject.title}</strong>
                  <span className="af-meta">Pick this one</span>
                </button>

                <span className="af-h2h-vs" aria-hidden="true">vs</span>

                <button
                  type="button"
                  className="af-h2h-choice"
                  onClick={() => setState(prev => advanceComparison(prev, false))}
                >
                  <div className="af-h2h-poster">
                    <Artwork
                      src={pivot.isComic ? comicCover(pivot.poster) : pivot.poster}
                      alt={pivot.title}
                      fallback={<span className="af-placeholder">{pivot.title}</span>}
                    />
                  </div>
                  <strong>{pivot.title}</strong>
                  <span className="af-meta">{pivot.score > 0 ? `Your rating: ${pivot.score}/10` : 'Existing rank'}</span>
                </button>
              </div>
            ) : (
              <div className="af-h2h-result">
                {mode === 'rate' ? (
                  <>
                    <p className="af-h2h-verdict">Suggested score: <strong>{suggestedScore} / 10</strong></p>
                    <p className="af-meta">Based on {state.steps} head-to-head comparisons against your rated titles.</p>
                    <div className="af-actions">
                      <button
                        type="button"
                        className="af-button af-primary"
                        onClick={() => {
                          onConfirmScore?.(suggestedScore);
                          onOpenChange(false);
                        }}
                      >
                        Apply {suggestedScore}/10
                      </button>
                      <button type="button" className="af-button af-secondary" onClick={() => setState(createBinaryRankState(pool.length))}>
                        Start over
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="af-h2h-verdict">Suggested rank: <strong>#{suggestedRank}</strong></p>
                    <p className="af-meta">Places “{subject.title}” at position #{suggestedRank} in this ranked list.</p>
                    <div className="af-actions">
                      <button
                        type="button"
                        className="af-button af-primary"
                        onClick={() => {
                          onConfirmRank?.(state.low);
                          onOpenChange(false);
                        }}
                      >
                        Move to #{suggestedRank}
                      </button>
                      <button type="button" className="af-button af-secondary" onClick={() => setState(createBinaryRankState(pool.length))}>
                        Start over
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
          <ModalToastHost />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function buildRatingComparisonCandidates(library: Library, subjectType: 'movie' | 'tv' | 'comic'): ComparisonCandidate[] {
  return Object.entries(library.ratings)
    .filter(([key, entry]) => !key.includes('/') && (subjectType === 'comic' ? entry.item.type === 'comic' : entry.item.type !== 'comic'))
    .map(([key, entry]) => ({
      key,
      title: entry.item.title,
      poster: (entry.item as Title | Comic).poster,
      isComic: entry.item.type === 'comic',
      score: savedRating(entry),
    }))
    .filter(c => c.score > 0)
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
}

export function buildFolderComparisonCandidates(folderItems: readonly SavedTitle[], library: Library): ComparisonCandidate[] {
  return folderItems.map(item => ({
    key: item.key,
    title: item.title,
    poster: item.poster,
    isComic: item.type === 'comic',
    score: savedRating(library.ratings[item.key]),
  }));
}
