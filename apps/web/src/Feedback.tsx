import type { ReactNode } from 'react';

export function InlineMessage({ children, tone = 'error', id, compact = false, className = '' }: Readonly<{
  children: ReactNode; tone?: 'error' | 'info' | 'success'; id?: string; compact?: boolean; className?: string;
}>) {
  const Tag = compact ? 'span' : 'p';
  return <Tag id={id} className={`af-inline-message af-inline-message-${tone} ${className}`.trim()}
    role={tone === 'error' ? 'alert' : 'status'}>{children}</Tag>;
}

export function FieldError({ id, children }: Readonly<{ id: string; children: ReactNode }>) {
  return children ? <InlineMessage id={id} className="af-field-error">{children}</InlineMessage> : null;
}
