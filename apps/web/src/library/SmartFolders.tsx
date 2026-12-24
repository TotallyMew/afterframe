import { Dialog } from '@base-ui/react/dialog';
import { isAnimeTitle, matchesVideoCategory } from '@afterframe/shared/discover';
import { useRef, useState } from 'react';
import { Icon } from '../components';
import {
  effectiveWatchStatus, folderColors, savedRating,
  type FolderColor, type Library, type LibraryControls, type SavedTitle, type SmartFolder, type SmartFolderRules,
} from '../library';
import { ModalToastHost } from '../Toast';
import { AfSelect, ModalPortalContext } from '../UiControls';

export const SMART_FOLDER_PRESETS: readonly { name: string; color: FolderColor; rules: SmartFolderRules }[] = [
  {
    name: 'Quick Movies (< 2h)',
    color: 'gold',
    rules: { mode: 'video', mediaType: 'movie', status: 'planned', maxRuntime: 120 },
  },
  {
    name: 'Top Rated (8+)',
    color: 'ember',
    rules: { mode: 'video', minRating: 8 },
  },
  {
    name: 'Active Anime',
    color: 'steel',
    rules: { mode: 'video', mediaType: 'anime', status: 'watching' },
  },
  {
    name: 'Active Manga',
    color: 'sage',
    rules: { mode: 'reading', status: 'watching' },
  },
];

export function matchesSmartFolder(item: SavedTitle, library: Library, rules: SmartFolderRules, counts?: Map<string, number>): boolean {
  if (rules.mode === 'reading' ? item.type !== 'comic' : item.type === 'comic') return false;

  const status = effectiveWatchStatus(item, library, counts);
  if (rules.status === 'active') {
    if (status !== 'planned' && status !== 'watching' && status !== 'hold') return false;
  } else if (rules.status && status !== rules.status) {
    return false;
  }

  if (rules.minRating && rules.minRating > 0) {
    const personal = savedRating(library.ratings[item.key]);
    const catalog = item.type !== 'comic' ? (item.rating?.score ?? 0) : 0;
    if (Math.max(personal, catalog) < rules.minRating) return false;
  }

  if (rules.mode === 'video' && item.type !== 'comic') {
    if (rules.mediaType && !matchesVideoCategory(item, rules.mediaType)) return false;
    if (rules.genre && item.genre !== rules.genre) return false;
    if (rules.maxRuntime && rules.maxRuntime > 0) {
      const minutes = item.duration ?? (item.type === 'tv' ? (isAnimeTitle(item) ? 24 : 45) : 0);
      if (minutes > 0 && minutes > rules.maxRuntime) return false;
    }
  } else if (rules.mode === 'reading' && item.type === 'comic') {
    if (rules.format && (item.format || 'manga') !== rules.format) return false;
  }

  return true;
}

export function SmartFolderBar({
  mode,
  counts,
  allSaved,
  activeSmartId,
  onSelectSmart,
  controls,
}: Readonly<{
  mode: 'video' | 'reading';
  allSaved: readonly SavedTitle[];
  counts?: Map<string, number>;
  activeSmartId: string;
  onSelectSmart: (id: string) => void;
  controls: LibraryControls;
}>) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [color, setColor] = useState<FolderColor>('steel');
  const [mediaType, setMediaType] = useState<'' | 'movie' | 'tv' | 'anime'>('');
  const [status, setStatus] = useState<'' | 'active' | 'watching' | 'completed' | 'hold' | 'dropped' | 'planned'>('planned');
  const [minRating, setMinRating] = useState('0');
  const [maxRuntime, setMaxRuntime] = useState('0');
  const closeRef = useRef<HTMLButtonElement>(null);
  const portalHostRef = useRef<HTMLDivElement>(null);

  const smartList = Object.values(controls.library.smartFolders ?? {})
    .filter(folder => folder.rules.mode === mode)
    .sort((a, b) => a.created - b.created);

  async function createSmart(rawName: string, folderColor: FolderColor, rules: SmartFolderRules) {
    const trimmed = rawName.trim().slice(0, 50);
    if (!trimmed) return;
    const id = `sf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const now = Date.now();
    const folder: SmartFolder = { id, name: trimmed, color: folderColor, rules, created: now, updated: now };
    const ok = await controls.saveSmartFolder(folder, id, `Created smart folder “${trimmed}”`);
    if (ok) {
      setOpen(false);
      setName('');
      onSelectSmart(id);
    }
  }

  const presets = SMART_FOLDER_PRESETS.filter(p => p.rules.mode === mode);

  return (
    <div className="af-smart-bar" aria-label="Smart folders">
      <div className="af-folder-chips">
        <span className="af-smart-label">Smart folders</span>
        {smartList.map(folder => {
          const count = allSaved.filter(item => matchesSmartFolder(item, controls.library, folder.rules, counts)).length;
          const active = activeSmartId === folder.id;
          return (
            <span key={folder.id} className={`af-smart-pill-wrap ${active ? 'is-active' : ''}`}>
              <button
                type="button"
                className={`af-folder-chip ${active ? 'is-active' : ''}`}
                aria-pressed={active}
                onClick={() => onSelectSmart(active ? '' : folder.id)}
              >
                <span className={`af-folder-dot is-${folder.color}`} aria-hidden="true" />
                <span>{folder.name}</span>
                <span className="af-pill-count">{count}</span>
              </button>
              <button
                type="button"
                className="af-smart-delete"
                aria-label={`Delete smart folder ${folder.name}`}
                onClick={() => {
                  if (active) onSelectSmart('');
                  void controls.saveSmartFolder(null, folder.id, `Removed smart folder “${folder.name}”`);
                }}
              >
                <Icon name="close" size="xs" />
              </button>
            </span>
          );
        })}

        <Dialog.Root open={open} onOpenChange={setOpen}>
          <Dialog.Trigger className="af-folder-chip af-folder-add-btn" disabled={!controls.ready}>
            <Icon name="plus" size="sm" />
            <span>New smart folder</span>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Backdrop className="af-scrim" />
            <Dialog.Popup className="af-modal af-modal-structured af-smart-modal" initialFocus={closeRef}>
              <ModalPortalContext.Provider value={portalHostRef}>
                <header className="af-settings-header">
                  <div>
                    <Dialog.Title>Create smart folder</Dialog.Title>
                    <p className="af-meta">Auto-updates whenever your Library changes.</p>
                  </div>
                  <Dialog.Close ref={closeRef} className="af-icon-button" aria-label="Close smart folder dialog">
                    <Icon name="close" />
                  </Dialog.Close>
                </header>
                <div className="af-pick-body">
                  {presets.length > 0 && (
                    <div className="af-smart-presets">
                      <span className="af-meta">One-click presets:</span>
                      <div className="af-seed-chips">
                        {presets.map(preset => (
                          <button
                            key={preset.name}
                            type="button"
                            className="af-pacing-pill"
                            onClick={() => void createSmart(preset.name, preset.color, preset.rules)}
                          >
                            + {preset.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <form
                    className="af-smart-form"
                    onSubmit={event => {
                      event.preventDefault();
                      void createSmart(name, color, {
                        mode,
                        ...(mode === 'video' && mediaType ? { mediaType } : {}),
                        ...(status ? { status } : {}),
                        ...(Number(minRating) > 0 ? { minRating: Number(minRating) } : {}),
                        ...(mode === 'video' && Number(maxRuntime) > 0 ? { maxRuntime: Number(maxRuntime) } : {}),
                      });
                    }}
                  >
                    <label className="af-pick-field">
                      <span>Folder name</span>
                      <input className="af-input" required maxLength={50} value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Weekend Watchlist" />
                    </label>
                    <div className="af-pick-filters">
                      <label className="af-pick-field">
                        <span>Status</span>
                        <AfSelect
                          ariaLabel="Smart folder status"
                          size="compact"
                          value={status}
                          options={[
                            { value: '', label: 'Any status' },
                            { value: 'planned', label: mode === 'reading' ? 'Plan to Read' : 'Plan to Watch' },
                            { value: 'watching', label: mode === 'reading' ? 'Reading' : 'Watching' },
                            { value: 'active', label: 'Unfinished' },
                            { value: 'completed', label: 'Completed' },
                            { value: 'hold', label: 'On-Hold' },
                          ]}
                          onChange={val => setStatus(val as typeof status)}
                        />
                      </label>
                      {mode === 'video' && (
                        <label className="af-pick-field">
                          <span>Type</span>
                          <AfSelect
                            ariaLabel="Smart folder media type"
                            size="compact"
                            value={mediaType}
                            options={[
                              { value: '', label: 'All types' },
                              { value: 'movie', label: 'Movies' },
                              { value: 'tv', label: 'TV Shows' },
                              { value: 'anime', label: 'Anime' },
                            ]}
                            onChange={val => setMediaType(val as typeof mediaType)}
                          />
                        </label>
                      )}
                      <label className="af-pick-field">
                        <span>Min rating</span>
                        <AfSelect
                          ariaLabel="Smart folder minimum rating"
                          size="compact"
                          value={minRating}
                          options={[
                            { value: '0', label: 'Any rating' },
                            { value: '7', label: '7.0+' },
                            { value: '8', label: '8.0+' },
                            { value: '9', label: '9.0+' },
                          ]}
                          onChange={setMinRating}
                        />
                      </label>
                      {mode === 'video' && (
                        <label className="af-pick-field">
                          <span>Max length</span>
                          <AfSelect
                            ariaLabel="Smart folder max runtime"
                            size="compact"
                            value={maxRuntime}
                            options={[
                              { value: '0', label: 'Any length' },
                              { value: '60', label: 'Under 60 min' },
                              { value: '120', label: 'Under 2 hours' },
                              { value: '150', label: 'Under 2.5 hours' },
                            ]}
                            onChange={setMaxRuntime}
                          />
                        </label>
                      )}
                    </div>
                    <div className="af-smart-colors">
                      {folderColors.map(c => (
                        <button
                          key={c}
                          type="button"
                          className={`af-folder-color-btn is-${c} ${color === c ? 'is-selected' : ''}`}
                          aria-label={`Color ${c}`}
                          aria-pressed={color === c}
                          onClick={() => setColor(c)}
                        />
                      ))}
                    </div>
                    <div className="af-actions">
                      <button type="submit" className="af-button af-primary" disabled={!name.trim()}>Create smart folder</button>
                    </div>
                  </form>
                </div>
                <div ref={portalHostRef} className="af-modal-portal-host" />
              </ModalPortalContext.Provider>
              <ModalToastHost />
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      </div>
    </div>
  );
}
