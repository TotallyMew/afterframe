import { Dialog } from '@base-ui/react/dialog';
import { useEffect, useRef, useState } from 'react';
import { webHref } from './catalog';
import { PageHeading } from './DirectoryChrome';
import { Icon } from './components';
import { ModalToastHost } from './Toast';
import { markWhatsNewSeen, WHATS_NEW_RELEASES, type WhatsNewRelease, type WhatsNewTag } from './whats-new';

const filterTags: readonly ('All' | WhatsNewTag)[] = ['All', 'New', 'Library', 'Discovery', 'Manga', 'Player', 'Schedule'];

function WhatsNewReleaseList({
  releases,
  tag,
  onNavigate,
}: Readonly<{
  releases: readonly WhatsNewRelease[];
  tag: 'All' | WhatsNewTag;
  onNavigate?: () => void;
}>) {
  const filtered = releases
    .map(release => ({
      ...release,
      items: tag === 'All' ? release.items : release.items.filter(item => item.tag === tag),
    }))
    .filter(release => release.items.length > 0);

  if (!filtered.length) {
    return <p className="af-meta af-whats-new-empty">No highlights in this category yet.</p>;
  }

  return (
    <div className="af-whats-new-list">
      {filtered.map(release => (
        <section className="af-whats-new-release" key={release.id} aria-labelledby={`af-wn-${release.id}`}>
          <div className="af-whats-new-release-head">
            <span className="af-whats-new-date">{release.date}</span>
            <span className={`af-whats-new-badge ${release.label === 'Latest' ? 'is-latest' : ''}`}>{release.label}</span>
          </div>
          <h3 id={`af-wn-${release.id}`}>{release.headline}</h3>
          <ul className="af-whats-new-items">
            {release.items.map(item => (
              <li className="af-whats-new-item" key={item.id}>
                <div className="af-whats-new-item-top">
                  <span className={`af-whats-new-tag is-${item.tag.toLowerCase()}`}>{item.tag}</span>
                  <strong>{item.title}</strong>
                </div>
                <p className="af-meta">{item.summary}</p>
                {item.href && item.actionLabel && (
                  <a
                    className="af-text-link af-whats-new-link"
                    href={webHref(item.href)}
                    onClick={() => onNavigate?.()}
                  >
                    {item.actionLabel}
                    <Icon name="right" size="sm" />
                  </a>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function WhatsNewDialog({
  open,
  onOpenChange,
  returnFocusRef,
}: Readonly<{
  open: boolean;
  onOpenChange: (next: boolean) => void;
  returnFocusRef?: { current: HTMLElement | null };
}>) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [tag, setTag] = useState<'All' | WhatsNewTag>('All');

  useEffect(() => {
    if (open) markWhatsNewSeen();
  }, [open]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="af-scrim" />
        <Dialog.Popup
          className="af-modal af-modal-structured af-whats-new-modal"
          initialFocus={closeRef}
          finalFocus={() => returnFocusRef?.current?.isConnected ? returnFocusRef.current : document.getElementById('main')}
        >
          <header className="af-settings-header">
            <div>
              <Dialog.Title>What’s new in Afterframe</Dialog.Title>
              <p className="af-meta">Recent features and improvements across discovery, library, playback, and manga.</p>
            </div>
            <Dialog.Close ref={closeRef} className="af-icon-button" aria-label="Close What's new">
              <Icon name="close" />
            </Dialog.Close>
          </header>
          <div className="af-whats-new-toolbar">
            <fieldset className="af-filters" aria-label="Filter updates by category">
              {filterTags.map(option => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={tag === option}
                  onClick={() => setTag(option)}
                >
                  {option}
                </button>
              ))}
            </fieldset>
          </div>
          <div className="af-whats-new-body">
            <WhatsNewReleaseList
              releases={WHATS_NEW_RELEASES}
              tag={tag}
              onNavigate={() => onOpenChange(false)}
            />
          </div>
          <footer className="af-whats-new-footer">
            <a className="af-text-link" href={webHref('whats-new')} onClick={() => onOpenChange(false)}>
              Open full changelog page
            </a>
            <button type="button" className="af-button af-primary af-control-compact" onClick={() => onOpenChange(false)}>
              Got it
            </button>
          </footer>
          <ModalToastHost />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function WhatsNewPage() {
  const [tag, setTag] = useState<'All' | WhatsNewTag>('All');

  useEffect(() => {
    document.title = "What's New · Afterframe";
    markWhatsNewSeen();
  }, []);

  return (
    <div className="af-wrap af-directory af-whats-new-page">
      <div className="af-section-head">
        <PageHeading title="What’s new" />
      </div>
      <p className="af-meta af-whats-new-intro">
        Highlights of new features and quality-of-life improvements shipped in Afterframe.
      </p>
      <fieldset className="af-filters" aria-label="Filter updates by category">
        {filterTags.map(option => (
          <button
            key={option}
            type="button"
            aria-pressed={tag === option}
            onClick={() => setTag(option)}
          >
            {option}
          </button>
        ))}
      </fieldset>
      <WhatsNewReleaseList releases={WHATS_NEW_RELEASES} tag={tag} />
    </div>
  );
}
