import { Popover } from '@base-ui/react/popover';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Icon } from '../components';
import { useConfirm } from '../ConfirmDialog';
import { folderColors, type Folder, type FolderColor, type LibraryControls } from '../library';
import { useToast } from '../Toast';

export function FolderBar({
  controls,
  activeFolderId,
  onSelectFolder,
  itemKeys,
}: Readonly<{
  controls: LibraryControls;
  activeFolderId: string;
  onSelectFolder: (id: string) => void;
  itemKeys: Set<string>;
}>) {
  const confirmAction = useConfirm();
  const { notify } = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<FolderColor>('ember');
  const [editing, setEditing] = useState<Folder | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState<FolderColor>('ember');
  const createInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (createOpen) createInputRef.current?.focus();
  }, [createOpen]);

  const folders = Object.values(controls.library.folders ?? {}).sort((a, b) => a.created - b.created);
  const activeFolder = folders.find(f => f.id === activeFolderId);

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    const created = await controls.createFolder(newName, newColor);
    if (!created) return;
    setNewName('');
    setNewColor('ember');
    setCreateOpen(false);
    notify({ message: `Created folder “${created.name}”.`, tone: 'success' });
  }

  async function handleRename(event: FormEvent) {
    event.preventDefault();
    if (!editing || !editName.trim()) return;
    const saved = await controls.renameFolder(editing.id, editName, editColor);
    if (!saved) return;
    notify({ message: `Updated folder “${editName.trim()}”.`, tone: 'success' });
    setEditing(null);
  }

  async function handleDelete(folder: Folder) {
    const ok = await confirmAction({
      title: `Delete “${folder.name}”?`,
      message: 'This deletes the folder only. Your saved movies, shows, and manga stay in your Library.',
      confirmLabel: 'Delete folder',
    });
    if (!ok) return;
    const deleted = await controls.deleteFolder(folder.id);
    if (!deleted) return;
    if (activeFolderId === folder.id) onSelectFolder('');
    notify({ message: `Deleted folder “${folder.name}”.`, tone: 'default' });
  }

  return (
    <section className="af-folder-bar" aria-label="Custom folders">
      <div className="af-folder-chips">
        <button
          type="button"
          className={`af-folder-chip ${!activeFolderId ? 'is-active' : ''}`}
          aria-pressed={!activeFolderId}
          onClick={() => onSelectFolder('')}
        >
          <span>All folders</span>
        </button>

        {folders.map(folder => {
          const count = folder.items.filter(key => itemKeys.has(key)).length;
          const active = activeFolderId === folder.id;
          return (
            <button
              key={folder.id}
              type="button"
              className={`af-folder-chip ${active ? 'is-active' : ''}`}
              aria-pressed={active}
              onClick={() => onSelectFolder(active ? '' : folder.id)}
            >
              <span className={`af-folder-dot is-${folder.color}`} aria-hidden="true" />
              <span>{folder.name}</span>
              <span className="af-folder-count">{count}</span>
            </button>
          );
        })}

        <Popover.Root open={createOpen} onOpenChange={setCreateOpen}>
          <Popover.Trigger className="af-folder-chip af-folder-add" disabled={!controls.ready}>
            <Icon name="plus" />
            <span>New folder</span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner className="af-popover-positioner" side="bottom" align="start" sideOffset={8} collisionPadding={12}>
              <Popover.Popup className="af-popover-popup af-folder-form-popup">
                <div className="af-popover-head">
                  <Popover.Title className="af-popover-title">New folder</Popover.Title>
                  <Popover.Close className="af-text-link af-popover-done" type="button">Cancel</Popover.Close>
                </div>
                <form className="af-folder-create-inline" onSubmit={handleCreate}>
                  <label className="af-sr-field">
                    <span className="sr-only">Folder name</span>
                    <input
                      ref={createInputRef}
                      type="text"
                      className="af-input"
                      placeholder="e.g. Favorites, Weekend Binge…"
                      maxLength={50}
                      value={newName}
                      onChange={event => setNewName(event.target.value)}
                    />
                  </label>
                  <div className="af-folder-create-row">
                    <div className="af-folder-swatches" role="radiogroup" aria-label="Folder color">
                      {folderColors.map((swatch, idx) => (
                        <button
                          key={swatch}
                          type="button"
                          className={`af-folder-swatch is-${swatch} ${newColor === swatch ? 'is-selected' : ''}`}
                          role="radio"
                          aria-checked={newColor === swatch}
                          tabIndex={newColor === swatch ? 0 : -1}
                          aria-label={`Color ${swatch}`}
                          onClick={() => setNewColor(swatch)}
                          onKeyDown={event => {
                            let nextIdx = -1;
                            if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIdx = (idx + 1) % folderColors.length;
                            else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIdx = (idx - 1 + folderColors.length) % folderColors.length;
                            else if (event.key === 'Home') nextIdx = 0;
                            else if (event.key === 'End') nextIdx = folderColors.length - 1;
                            if (nextIdx < 0) return;
                            event.preventDefault();
                            setNewColor(folderColors[nextIdx]);
                            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIdx]?.focus();
                          }}
                        />
                      ))}
                    </div>
                    <button type="submit" className="af-button af-primary af-folder-submit" disabled={!newName.trim()}>
                      Create
                    </button>
                  </div>
                </form>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>

      {activeFolder && (
        <div className="af-folder-active-actions">
          <Popover.Root open={editing?.id === activeFolder.id} onOpenChange={open => {
            if (open) {
              setEditing(activeFolder);
              setEditName(activeFolder.name);
              setEditColor(activeFolder.color);
            } else {
              setEditing(null);
            }
          }}>
            <Popover.Trigger className="af-text-link" type="button">Rename</Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner className="af-popover-positioner" side="bottom" align="end" sideOffset={8} collisionPadding={12}>
                <Popover.Popup className="af-popover-popup af-folder-form-popup">
                  <div className="af-popover-head">
                    <Popover.Title className="af-popover-title">Edit folder</Popover.Title>
                    <Popover.Close className="af-text-link af-popover-done" type="button">Cancel</Popover.Close>
                  </div>
                  <form className="af-folder-create-inline" onSubmit={handleRename}>
                    <label className="af-sr-field">
                      <span className="sr-only">Edit folder name</span>
                      <input
                        type="text"
                        className="af-input"
                        placeholder="Folder name"
                        maxLength={50}
                        value={editName}
                        onChange={event => setEditName(event.target.value)}
                      />
                    </label>
                    <div className="af-folder-create-row">
                      <div className="af-folder-swatches" role="radiogroup" aria-label="Folder color">
                        {folderColors.map((swatch, idx) => (
                          <button
                            key={swatch}
                            type="button"
                            className={`af-folder-swatch is-${swatch} ${editColor === swatch ? 'is-selected' : ''}`}
                            role="radio"
                            aria-checked={editColor === swatch}
                            tabIndex={editColor === swatch ? 0 : -1}
                            aria-label={`Color ${swatch}`}
                            onClick={() => setEditColor(swatch)}
                            onKeyDown={event => {
                              let nextIdx = -1;
                              if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIdx = (idx + 1) % folderColors.length;
                              else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIdx = (idx - 1 + folderColors.length) % folderColors.length;
                              else if (event.key === 'Home') nextIdx = 0;
                              else if (event.key === 'End') nextIdx = folderColors.length - 1;
                              if (nextIdx < 0) return;
                              event.preventDefault();
                              setEditColor(folderColors[nextIdx]);
                              event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIdx]?.focus();
                            }}
                          />
                        ))}
                      </div>
                      <button type="submit" className="af-button af-primary af-folder-submit" disabled={!editName.trim()}>
                        Save
                      </button>
                    </div>
                  </form>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
          <button type="button" className="af-text-link af-danger-link" onClick={() => void handleDelete(activeFolder)}>
            Delete folder
          </button>
        </div>
      )}
    </section>
  );
}
