import { ModalToastHost } from './Toast';
import { IconFrame } from './IconFrame';
import { Icon, type IconName } from './Icons';
import { Dialog } from '@base-ui/react/dialog';
import { Popover } from '@base-ui/react/popover';
import { Select } from '@base-ui/react/select';
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';

export const COMPACT_BROWSE_QUERY = '(max-width: 45rem), (max-width: 64rem) and (max-height: 31.25rem)';

const EMPTY_SENTINEL = '__af_empty__';

export const ModalPortalContext = createContext<RefObject<HTMLDivElement | null> | null>(null);

export function ViewToggle<T extends string>({ value, options, onChange, label = 'View mode' }: Readonly<{
  value: T; options: readonly { value: T; label: string; icon: ReactNode }[]; onChange: (value: T) => void; label?: string;
}>) {
  return <fieldset className="af-view-toggle" aria-label={label}>
    {options.map(option => <button key={option.value} type="button"
      className={`af-icon-button ${value === option.value ? 'is-active' : ''}`} aria-pressed={value === option.value}
      aria-label={option.label} title={option.label} onClick={() => onChange(option.value)}>{option.icon}</button>)}
  </fieldset>;
}

export function SwitchField({ label, description, checked, disabled, busy, onChange, children }: Readonly<{
  label: string; description?: string; checked: boolean; disabled?: boolean; busy?: boolean; onChange: (checked: boolean) => void; children?: ReactNode;
}>) {
  return <div className="af-settings-row">
    <label><span>{label}{description && <small>{description}</small>}</span>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} aria-disabled={busy || undefined} aria-busy={busy || undefined}
        onClick={event => { if (busy) event.preventDefault(); }} onChange={event => { if (!busy) onChange(event.target.checked); }} />
    </label>
    {children}
  </div>;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false
  ));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

export interface SelectOption {
  value: string;
  label: string;
  decoration?: ReactNode;
}

export function AfSelect({
  options,
  value,
  defaultValue,
  onChange,
  name,
  id,
  ariaLabel,
  ariaLabelledBy,
  disabled,
  className = '',
  placeholder,
  size = 'default',
  triggerClassName = '',
  scrollHint,
}: Readonly<{
  options: readonly SelectOption[];
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  name?: string;
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
  size?: 'default' | 'compact';
  triggerClassName?: string;
  scrollHint?: string;
}>) {
  const modalPortal = useContext(ModalPortalContext);
  const controlled = value !== undefined;
  const [internal, setInternal] = useState(defaultValue ?? options[0]?.value ?? '');
  useEffect(() => {
    if (!controlled && defaultValue !== undefined) setInternal(defaultValue);
  }, [controlled, defaultValue]);

  const current = controlled ? value : internal;
  const encode = (raw: string) => (raw === '' ? EMPTY_SENTINEL : raw);
  const decode = (raw: string | null) => (raw === null || raw === EMPTY_SENTINEL ? '' : raw);

  const itemsMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const opt of options) map[encode(opt.value)] = opt.label;
    return map;
  }, [options]);

  const selectedDecoration = options.find(option => option.value === current)?.decoration;
  const selectedLabel = itemsMap[encode(current)] ?? placeholder ?? options[0]?.label ?? '';

  function handleValueChange(next: string | null) {
    const decoded = decode(next);
    if (!controlled) setInternal(decoded);
    onChange?.(decoded);
  }

  return (
    <span className={`af-select-wrap ${className}`.trim()}>
      {name && <input type="hidden" name={name} value={current} />}
      <Select.Root
        value={encode(current)}
        onValueChange={handleValueChange}
        items={itemsMap}
        disabled={disabled}
        modal={false}
      >
        <Select.Trigger
          id={id}
          className={`af-select af-select-trigger ${size === 'compact' ? 'af-control-compact' : ''} ${triggerClassName}`.trim()}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
        >
          <Select.Value className="af-select-value">
            {() => <>{selectedDecoration}<span className="af-select-label">{selectedLabel}</span></>}
          </Select.Value>
          <Select.Icon className="af-select-chevron" aria-hidden="true">
            <IconFrame size="sm">
              <path d="m6 9 6 6 6-6" />
            </IconFrame>
          </Select.Icon>
        </Select.Trigger>
        <Select.Portal container={modalPortal ?? undefined}>
          <Select.Positioner className="af-select-positioner" side="bottom" sideOffset={6} align="start" alignItemWithTrigger={false}>
            <Select.Popup className="af-select-popup">
              <Select.List className="af-select-list">
                {options.map(opt => (
                  <Select.Item key={encode(opt.value)} value={encode(opt.value)} className="af-select-item">
                    <Select.ItemIndicator className="af-select-check" aria-hidden="true">
                      <IconFrame size="xs">
                        <path d="m5 12 4 4L19 6" />
                      </IconFrame>
                    </Select.ItemIndicator>
                    <Select.ItemText className="af-select-item-text">{opt.decoration}<span className="af-select-label">{opt.label}</span></Select.ItemText>
                  </Select.Item>
                ))}
              </Select.List>
              {scrollHint && <p className="af-select-scroll-hint">{scrollHint}</p>}
            </Select.Popup>
          </Select.Positioner>
        </Select.Portal>
      </Select.Root>
    </span>
  );
}

export function FilterPopover({
  label = 'More filters',
  activeCount = 0,
  size = 'default',
  icon,
  open,
  onOpenChange,
  children,
}: Readonly<{
  label?: string;
  activeCount?: number;
  size?: 'default' | 'compact';
  icon?: IconName;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  children: ReactNode;
}>) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const titleId = useId();
  return (
    <span className="af-more-filters-wrap" ref={hostRef}>
      <Popover.Root open={open} onOpenChange={onOpenChange}>
        <Popover.Trigger className={`af-button af-secondary af-more-filters-trigger ${size === 'compact' ? 'af-control-compact' : ''} ${activeCount > 0 ? 'has-active' : ''}`.trim()}>
          {icon ? <Icon name={icon} size="sm" /> : (
            <IconFrame size="sm">
              <path d="M4 6h16M7 12h10M10 18h4" />
            </IconFrame>
          )}
          <span>{label}</span>
          {activeCount > 0 && <span className="af-filter-badge">{activeCount}<span className="sr-only"> active</span></span>}
          <IconFrame size="xs" className="af-filter-chevron">
            <path d="m6 9 6 6 6-6" />
          </IconFrame>
        </Popover.Trigger>
        <Popover.Portal container={hostRef} keepMounted>
          <Popover.Positioner className="af-popover-positioner" side="bottom" align="end" sideOffset={8} collisionPadding={12}>
            <Popover.Popup className="af-popover-popup af-filter-popover" aria-labelledby={titleId}>
              <div className="af-popover-head">
                <Popover.Title id={titleId} className="af-popover-title">{label}</Popover.Title>
                <Popover.Close className="af-text-link af-popover-done" type="button">Done</Popover.Close>
              </div>
              <div className="af-filter-panel">
                {children}
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </span>
  );
}

export function MobileFilterSheet({
  open,
  onOpenChange,
  title = 'Filters',
  activeCount = 0,
  children,
}: Readonly<{
  open: boolean;
  onOpenChange: (next: boolean) => void;
  title?: string;
  activeCount?: number;
  children: ReactNode;
}>) {
  const portalHostRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startY: number } | null>(null);
  const [dragOffset, setDragOffset] = useState(0);

  useEffect(() => {
    if (!open) {
      dragRef.current = null;
      setDragOffset(0);
    }
  }, [open]);

  function onDragStart(event: React.PointerEvent<HTMLDivElement>) {
    if (event.target instanceof HTMLElement && event.target.closest('button, a, input, select')) return;
    dragRef.current = { pointerId: event.pointerId, startY: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onDragMove(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dy = Math.max(0, event.clientY - drag.startY);
    setDragOffset(dy);
  }

  function onDragEnd(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const dy = event.clientY - drag.startY;
    setDragOffset(0);
    if (dy > 72) onOpenChange(false);
  }

  function onDragCancel() {
    dragRef.current = null;
    setDragOffset(0);
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Trigger className={`af-button af-secondary af-mobile-filter-trigger ${activeCount > 0 ? 'has-active' : ''}`}>
        <IconFrame size="sm">
          <path d="M4 6h16M7 12h10M10 18h4" />
        </IconFrame>
        <span>{title}</span>
        {activeCount > 0 && <span className="af-filter-badge">{activeCount}<span className="sr-only"> active</span></span>}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="af-scrim af-sheet-scrim" />
        <Dialog.Popup
          className="af-mobile-sheet af-filter-sheet"
          style={dragOffset > 0 ? { transform: `translateY(${dragOffset}px)`, transition: 'none' } : undefined}
        >
          <ModalPortalContext.Provider value={portalHostRef}>
            <div
              className="af-sheet-drag-zone"
              onPointerDown={onDragStart}
              onPointerMove={onDragMove}
              onPointerUp={onDragEnd}
              onPointerCancel={onDragCancel}
            >
              <div className="af-sheet-handle" aria-hidden="true" />
              <header className="af-sheet-head">
                <Dialog.Title>{title}</Dialog.Title>
                <Dialog.Close className="af-icon-button" aria-label={`Close ${title.toLowerCase()}`}>
                  <IconFrame>
                    <path d="m6 6 12 12M6 18 18 6" />
                  </IconFrame>
                </Dialog.Close>
              </header>
            </div>
            <div className="af-sheet-body">{children}</div>
            <div ref={portalHostRef} className="af-modal-portal-host" />
          </ModalPortalContext.Provider>
          <ModalToastHost />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
