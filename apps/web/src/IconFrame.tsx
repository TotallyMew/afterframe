import type { ComponentProps } from 'react';

export type IconSize = 'xs' | 'sm' | 'md' | 'lg';
const dimensions = { xs: 14, sm: 16, md: 20, lg: 24 } as const;

export function IconFrame({ size = 'md', className = '', children, ...props }: ComponentProps<'svg'> & { size?: IconSize }) {
  return <svg className={`af-icon af-icon-${size} ${className}`.trim()} width={dimensions[size]} height={dimensions[size]}
    viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>{children}</svg>;
}
