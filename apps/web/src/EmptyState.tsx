import type { ReactNode } from 'react';
import { Icon } from './components';

export type EmptyEmblem = 'film' | 'book' | 'search' | 'bookmark' | 'clock' | 'settings' | 'bell' | 'folder';

export function EmptyState({
  icon,
  title,
  description,
  actions,
  headingLevel = 2,
  compact = false,
}: Readonly<{
  icon: EmptyEmblem;
  title: string;
  description: string;
  actions?: ReactNode;
  headingLevel?: 2 | 3;
  compact?: boolean;
}>) {
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  return <div className={`af-empty-state${compact ? ' is-compact' : ''}`}>
    <span className="af-empty-emblem" aria-hidden="true">
      <Icon name={icon} />
    </span>
    <div className="af-empty-copy">
      <Heading>{title}</Heading>
      <p className="af-meta">{description}</p>
      {actions && <div className="af-actions">{actions}</div>}
    </div>
  </div>;
}
