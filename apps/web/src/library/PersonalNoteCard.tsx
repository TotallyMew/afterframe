import { useState } from 'react';
import { formatDate } from '../catalog';
import { Icon } from '../components';
import type { LibraryControls } from '../library';

export function PersonalNoteCard({
  itemKey,
  title,
  controls,
  compact = false,
}: Readonly<{
  itemKey: string;
  title: string;
  controls: LibraryControls;
  compact?: boolean;
}>) {
  const existing = controls.library.notes?.[itemKey];
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(existing?.text ?? '');
  const [spoiler, setSpoiler] = useState(Boolean(existing?.spoiler));
  const [revealed, setRevealed] = useState(false);
  const pending = controls.isPending(`note/${itemKey}`);

  function openEditor() {
    setText(existing?.text ?? '');
    setSpoiler(Boolean(existing?.spoiler));
    setEditing(true);
  }

  async function handleSave() {
    const ok = await controls.saveNote(itemKey, title, text, spoiler);
    if (ok) {
      setEditing(false);
      setRevealed(false);
    }
  }

  if (editing) {
    return (
      <section className={`af-note-card is-editing ${compact ? 'is-compact' : ''}`} aria-label={`Edit personal note for ${title}`}>
        <div className="af-note-head">
          <strong>Your note / micro-review</strong>
          <span className="af-meta">{text.trim().length} / 2000</span>
        </div>
        <textarea
          className="af-input af-note-textarea"
          rows={compact ? 3 : 4}
          maxLength={2000}
          placeholder="Jot down thoughts, favorite moments, or a quick review…"
          value={text}
          onChange={event => setText(event.target.value)}
        />
        <div className="af-note-editor-footer">
          <label className="af-note-spoiler-check">
            <input type="checkbox" checked={spoiler} onChange={event => setSpoiler(event.target.checked)} />
            <span>Contains spoilers (blur until clicked)</span>
          </label>
          <div className="af-actions">
            {existing && (
              <button
                type="button"
                className="af-text-link af-danger-link"
                disabled={pending}
                onClick={() => void controls.saveNote(itemKey, title, '', false).then(ok => { if (ok) setEditing(false); })}
              >
                Delete
              </button>
            )}
            <button type="button" className="af-button af-secondary af-control-compact" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button type="button" className="af-button af-primary af-control-compact" disabled={pending || !controls.ready} onClick={() => void handleSave()}>
              {pending ? 'Saving…' : 'Save note'}
            </button>
          </div>
        </div>
      </section>
    );
  }

  if (!existing) {
    return (
      <div className={`af-note-empty-row ${compact ? 'is-compact' : ''}`}>
        <button type="button" className="af-button af-secondary af-control-compact" disabled={!controls.ready} onClick={openEditor}>
          <Icon name="plus" size="sm" />
          <span>Add personal note</span>
        </button>
      </div>
    );
  }

  const hideText = Boolean(existing.spoiler && !revealed);

  return (
    <section className={`af-note-card ${compact ? 'is-compact' : ''}`} aria-label={`Personal note for ${title}`}>
      <div className="af-note-head">
        <div className="af-note-title-row">
          <strong>Your note</strong>
          {existing.spoiler && <span className="af-whats-new-tag">Spoiler</span>}
          <span className="af-meta">{formatDate(new Date(existing.updated).toISOString())}</span>
        </div>
        <button type="button" className="af-text-link" disabled={!controls.ready} onClick={openEditor}>
          Edit
        </button>
      </div>
      {hideText ? (
        <button type="button" className="af-note-spoiler-cover" onClick={() => setRevealed(true)}>
          <Icon name="eye" size="sm" />
          <span>Spoiler note hidden — click to reveal</span>
        </button>
      ) : (
        <p className="af-note-body">{existing.text}</p>
      )}
    </section>
  );
}
