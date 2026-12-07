import { useId, useState } from 'react';

export function DetailsSynopsis({ text }: Readonly<{ text: string }>) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const canExpand = text.length > 200;
  return <div className="af-details-synopsis">
    <p id={id} className={`af-overview ${canExpand && !expanded ? 'is-collapsed' : ''}`}>{text}</p>
    {canExpand && <button type="button" className="af-text-link af-synopsis-toggle" aria-expanded={expanded}
      aria-controls={id} onClick={() => setExpanded(value => !value)}>{expanded ? 'Show less' : 'Read full synopsis'}</button>}
  </div>;
}
