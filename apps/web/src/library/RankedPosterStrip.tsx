import { useState } from 'react';
import { Icon } from '../components';
import { savedRating, type Folder, type Library, type LibraryControls, type SavedTitle } from '../library';
import { useToast } from '../Toast';
import { buildFolderComparisonCandidates, HeadToHeadModal } from './HeadToHeadModal';

function loadPosterImage(src: string | undefined): Promise<HTMLImageElement | null> {
  if (!src || typeof Image === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = window.setTimeout(() => resolve(null), 3000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = src;
  });
}

export async function exportRankedPosterStripPng(
  folderName: string,
  items: readonly SavedTitle[],
  library: Library,
): Promise<boolean> {
  if (typeof document === 'undefined' || !items.length) return false;
  const top = items.slice(0, 10);
  const loadedPosters = await Promise.all(top.map(item => loadPosterImage(item.poster)));
  const cols = Math.min(5, top.length);
  const rows = Math.ceil(top.length / cols);
  const pad = 40;
  const gap = 20;
  const cardW = 180;
  const cardH = 270;
  const captionH = 52;
  const headerH = 84;
  const footerH = 40;
  const width = pad * 2 + cols * cardW + (cols - 1) * gap;
  const height = headerH + pad + rows * (cardH + captionH + gap) + footerH;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  ctx.fillStyle = '#121416';
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = '#efb09d';
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.fillText('AFTERFRAME RANKED LIST', pad, 40);

  ctx.fillStyle = '#f3ece0';
  ctx.font = '700 28px Inter, system-ui, sans-serif';
  ctx.fillText(folderName.slice(0, 46), pad, 74);

  top.forEach((item, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const x = pad + col * (cardW + gap);
    const y = headerH + 16 + row * (cardH + captionH + gap);

    ctx.fillStyle = '#1b1e21';
    ctx.fillRect(x, y, cardW, cardH);

    const img = loadedPosters[index];
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const scale = Math.max(cardW / img.naturalWidth, cardH / img.naturalHeight);
      const sw = cardW / scale;
      const sh = cardH / scale;
      const sx = (img.naturalWidth - sw) / 2;
      const sy = (img.naturalHeight - sh) / 2;
      ctx.drawImage(img, sx, sy, sw, sh, x, y, cardW, cardH);
    } else {
      ctx.fillStyle = '#b5b0a7';
      ctx.font = '600 15px Inter, system-ui, sans-serif';
      ctx.fillText(item.title.slice(0, 24), x + 12, y + cardH / 2, cardW - 24);
    }

    ctx.strokeStyle = '#363b3f';
    ctx.lineWidth = 1;
    ctx.strokeRect(x, y, cardW, cardH);

    // Rank badge
    ctx.fillStyle = '#a74736';
    ctx.fillRect(x + 10, y + 10, 40, 26);
    ctx.fillStyle = '#fff7ef';
    ctx.font = '700 14px Inter, system-ui, sans-serif';
    ctx.fillText(`#${index + 1}`, x + 18, y + 28);

    // Caption below card
    ctx.fillStyle = '#f3ece0';
    ctx.font = '600 14px Inter, system-ui, sans-serif';
    ctx.fillText(item.title.slice(0, 22), x, y + cardH + 22, cardW);

    const score = savedRating(library.ratings[item.key]);
    const meta = [item.year ? String(item.year) : '', score > 0 ? `★ ${score}/10` : ''].filter(Boolean).join(' · ');
    if (meta) {
      ctx.fillStyle = '#e4af5b';
      ctx.font = '600 12px Inter, system-ui, sans-serif';
      ctx.fillText(meta, x, y + cardH + 40, cardW);
    }
  });

  ctx.fillStyle = '#b5b0a7';
  ctx.font = '500 12px Inter, system-ui, sans-serif';
  ctx.fillText(`afterframe · ${top.length} ranked ${top.length === 1 ? 'title' : 'titles'}`, pad, height - 18);

  try {
    const link = document.createElement('a');
    link.download = `${folderName.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'ranked-list'}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
    return true;
  } catch {
    return false;
  }
}

export function RankedFolderBar({
  folder,
  folderItems,
  controls,
}: Readonly<{
  folder: Folder;
  folderItems: readonly SavedTitle[];
  controls: LibraryControls;
}>) {
  const { notify } = useToast();
  const [comparingItem, setComparingItem] = useState<SavedTitle | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const orderedItems = folder.items
    .map(key => folderItems.find(item => item.key === key))
    .filter((item): item is SavedTitle => Boolean(item));

  function moveItem(key: string, delta: -1 | 1) {
    const idx = folder.items.indexOf(key);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= folder.items.length) return;
    const next = [...folder.items];
    const [removed] = next.splice(idx, 1);
    next.splice(target, 0, removed);
    void controls.reorderFolderItems(folder.id, next);
  }

  function moveItemToIndex(key: string, insertIndex: number) {
    const without = folder.items.filter(k => k !== key);
    const bounded = Math.max(0, Math.min(without.length, insertIndex));
    without.splice(bounded, 0, key);
    void controls.reorderFolderItems(folder.id, without);
  }

  async function handleExport() {
    setExporting(true);
    try {
      const ok = await exportRankedPosterStripPng(folder.name, orderedItems, controls.library);
      if (ok) notify({ message: `Exported poster strip for “${folder.name}”.`, tone: 'success' });
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="af-ranked-panel" aria-label={`Ranking controls for ${folder.name}`}>
      <div className="af-ranked-head">
        <div className="af-ranked-title">
          <span className={`af-folder-dot is-${folder.color}`} aria-hidden="true" />
          <strong>{folder.name}</strong>
          <span className="af-meta">{folder.ranked ? 'Ranked list (#1–#' + orderedItems.length + ')' : 'Standard folder'}</span>
        </div>
        <div className="af-actions">
          <button
            type="button"
            className={`af-button af-secondary af-control-compact ${folder.ranked ? 'is-active' : ''}`}
            disabled={!controls.ready}
            onClick={() => void controls.toggleFolderRanked(folder.id)}
          >
            {folder.ranked ? 'Disable ranking' : 'Enable ranked list'}
          </button>
          {folder.ranked && orderedItems.length > 0 && (
            <button
              type="button"
              className="af-button af-primary af-control-compact"
              disabled={exporting}
              onClick={() => void handleExport()}
            >
              {exporting ? 'Exporting…' : 'Export poster strip'}
            </button>
          )}
        </div>
      </div>

      {folder.ranked && orderedItems.length > 0 && (
        <ol className="af-ranked-list">
          {orderedItems.map((item, idx) => {
            const score = savedRating(controls.library.ratings[item.key]);
            return (
              <li
                key={item.key}
                className={`af-ranked-row ${dragKey === item.key ? 'is-dragging' : ''}`}
                draggable
                onDragStart={() => setDragKey(item.key)}
                onDragOver={event => event.preventDefault()}
                onDrop={() => {
                  if (dragKey && dragKey !== item.key) moveItemToIndex(dragKey, idx);
                  setDragKey(null);
                }}
                onDragEnd={() => setDragKey(null)}
              >
                <span className="af-ranked-num af-tabular">#{idx + 1}</span>
                <div className="af-ranked-copy">
                  <strong>{item.title}</strong>
                  <span className="af-meta">
                    {[item.year, score > 0 ? `★ ${score}/10` : ''].filter(Boolean).join(' · ')}
                  </span>
                </div>
                <div className="af-ranked-actions">
                  {orderedItems.length > 1 && (
                    <button
                      type="button"
                      className="af-text-link"
                      onClick={() => setComparingItem(item)}
                    >
                      Compare
                    </button>
                  )}
                  <button
                    type="button"
                    className="af-icon-button"
                    aria-label={`Move ${item.title} up`}
                    disabled={idx === 0 || !controls.ready}
                    onClick={() => moveItem(item.key, -1)}
                  >
                    <Icon name="left" size="sm" />
                  </button>
                  <button
                    type="button"
                    className="af-icon-button"
                    aria-label={`Move ${item.title} down`}
                    disabled={idx === orderedItems.length - 1 || !controls.ready}
                    onClick={() => moveItem(item.key, 1)}
                  >
                    <Icon name="right" size="sm" />
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {comparingItem && (
        <HeadToHeadModal
          open
          onOpenChange={next => { if (!next) setComparingItem(null); }}
          subject={{ key: comparingItem.key, title: comparingItem.title, poster: comparingItem.poster, isComic: comparingItem.type === 'comic' }}
          candidates={buildFolderComparisonCandidates(orderedItems, controls.library)}
          mode="rank"
          onConfirmRank={insertIndex => {
            moveItemToIndex(comparingItem.key, insertIndex);
            setComparingItem(null);
          }}
        />
      )}
    </section>
  );
}
