import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icons';
import './Toast.css';

export type ToastTone = 'default' | 'success' | 'error';

export interface ToastAction {
  label: string;
  onAction: () => void;
}

export interface ToastOptions {
  id?: string;
  message: string;
  tone?: ToastTone;
  action?: ToastAction;
  duration?: number;
}

interface ToastItem extends ToastOptions {
  id: string;
  tone: ToastTone;
  duration: number;
}

interface Announcement {
  text: string;
  seq: number;
}

interface ToastContextValue {
  notify: (options: ToastOptions | string) => string;
  dismiss: (id: string) => void;
  registerHost: (host: HTMLDivElement) => () => void;
}

const ToastContext = createContext<ToastContextValue>({
  notify: () => '',
  dismiss: () => {},
  registerHost: () => () => {},
});

export function useToast() {
  return useContext(ToastContext);
}

// Keep feedback inside the active dialog's accessible and visual context.
export function ModalToastHost() {
  const { registerHost } = useToast();
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => host.current ? registerHost(host.current) : undefined, [registerHost]);
  return <div ref={host} className="af-modal-toast-host" />;
}

let counter = 0;

export function ToastProvider({
  children,
  libraryFeedback,
}: Readonly<{
  children: ReactNode;
  libraryFeedback?: { message: string; onUndo?: () => void };
}>) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastsRef = useRef<ToastItem[]>([]);
  const [hosts, setHosts] = useState<HTMLDivElement[]>([]);
  const registerHost = useCallback((host: HTMLDivElement) => {
    setHosts(current => [...current, host]);
    return () => setHosts(current => current.filter(candidate => candidate !== host));
  }, []);
  const activeHost = hosts.at(-1);
  const [politeAnnouncement, setPoliteAnnouncement] = useState<Announcement>({ text: '', seq: 0 });
  const [alertAnnouncement, setAlertAnnouncement] = useState<Announcement>({ text: '', seq: 0 });
  const timers = useRef(new Map<string, number>());
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const libraryUndoRef = useRef<(() => void) | undefined>(undefined);
  libraryUndoRef.current = libraryFeedback?.onUndo;

  const isPaused = () => hoveredRef.current || focusedRef.current;

  const clearTimer = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  const dismiss = useCallback((id: string) => {
    clearTimer(id);
    const next = toastsRef.current.filter(item => item.id !== id);
    toastsRef.current = next;
    setToasts(next);
  }, [clearTimer]);

  const scheduleDismiss = useCallback((id: string, duration: number) => {
    if (duration <= 0) return;
    clearTimer(id);
    const timer = window.setTimeout(() => {
      timers.current.delete(id);
      if (!isPaused()) {
        const next = toastsRef.current.filter(item => item.id !== id);
        toastsRef.current = next;
        setToasts(next);
      }
    }, duration);
    timers.current.set(id, timer);
  }, [clearTimer]);

  const resumeTimers = useCallback(() => {
    if (isPaused()) return;
    for (const item of toastsRef.current) {
      if (!timers.current.has(item.id) && item.duration > 0) {
        scheduleDismiss(item.id, 2200);
      }
    }
  }, [scheduleDismiss]);

  const notify = useCallback((input: ToastOptions | string) => {
    const options: ToastOptions = typeof input === 'string' ? { message: input } : input;
    const id = options.id || `toast-${++counter}`;
    const duration = options.duration ?? (options.action ? 20_000 : 4200);
    const item: ToastItem = {
      id,
      message: options.message,
      tone: options.tone ?? 'default',
      action: options.action,
      duration,
    };
    const filtered = toastsRef.current.filter(existing => existing.id !== id);
    if (filtered.length > 2) {
      for (const evicted of filtered.slice(0, filtered.length - 2)) {
        clearTimer(evicted.id);
      }
    }
    const next = [...filtered.slice(-2), item];
    toastsRef.current = next;
    setToasts(next);
    if (item.tone === 'error') {
      setAlertAnnouncement(prev => ({ text: item.message, seq: prev.seq + 1 }));
    } else {
      const text = item.action ? `${item.message} (${item.action.label} available in Status alerts)` : item.message;
      setPoliteAnnouncement(prev => ({ text, seq: prev.seq + 1 }));
    }
    scheduleDismiss(id, duration);
    return id;
  }, [clearTimer, scheduleDismiss]);

  // Bridge library mutation feedback into the unified toast system
  const lastFeedbackRef = useRef('');
  const hasLibraryUndo = Boolean(libraryFeedback?.onUndo);
  useEffect(() => {
    const msg = libraryFeedback?.message || '';
    if (!msg) {
      if (lastFeedbackRef.current) {
        lastFeedbackRef.current = '';
        dismiss('library-mutation');
      }
      return;
    }
    const signature = `${msg}:${hasLibraryUndo}`;
    if (signature === lastFeedbackRef.current) return;
    lastFeedbackRef.current = signature;
    notify({
      id: 'library-mutation',
      message: msg,
      tone: 'success',
      action: hasLibraryUndo ? { label: 'Undo', onAction: () => { libraryUndoRef.current?.(); } } : undefined,
      duration: hasLibraryUndo ? 20_000 : 4000,
    });
  }, [libraryFeedback?.message, hasLibraryUndo, notify, dismiss]);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const timer of map.values()) clearTimeout(timer);
      map.clear();
    };
  }, []);

  const handleMouseEnter = () => { hoveredRef.current = true; };
  const handleMouseLeave = () => {
    hoveredRef.current = false;
    resumeTimers();
  };
  const handleFocusCapture = () => { focusedRef.current = true; };
  const handleBlurCapture = (event: FocusEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    focusedRef.current = false;
    resumeTimers();
  };
  const handleToastKeyDown = (event: KeyboardEvent<HTMLDivElement>, id: string) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      dismiss(id);
    }
  };

  const contextValue = useMemo(() => ({ notify, dismiss, registerHost }), [notify, dismiss, registerHost]);

  return <ToastContext.Provider value={contextValue}>
    {children}
    {createPortal(<>
    <output className="sr-only" aria-live="polite" aria-atomic="true">
      {politeAnnouncement.text ? <span key={politeAnnouncement.seq}>{politeAnnouncement.text}</span> : null}
    </output>
    <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
      {alertAnnouncement.text ? <span key={alertAnnouncement.seq}>{alertAnnouncement.text}</span> : null}
    </div>
    <section
      className={`af-toast-region${activeHost ? ' is-modal' : ''}`}
      aria-label="Status alerts"
      hidden={toasts.length === 0}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
    >
      {toasts.map(toast => (
        <div
          key={toast.id}
          className={`af-toast af-toast-${toast.tone}`}
          onKeyDown={event => handleToastKeyDown(event, toast.id)}
        >
          <span className="af-toast-message">{toast.message}</span>
          <div className="af-toast-actions">
            {toast.action && (
              <button
                type="button"
                className="af-toast-action"
                onClick={() => {
                  toast.action?.onAction();
                  dismiss(toast.id);
                }}
              >
                {toast.action.label}
              </button>
            )}
            <button
              type="button"
              className="af-toast-close"
              aria-label="Dismiss alert"
              onClick={() => dismiss(toast.id)}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
      ))}
    </section>
    </>, activeHost ?? document.body)}
  </ToastContext.Provider>;
}
