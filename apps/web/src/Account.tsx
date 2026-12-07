import { Dialog } from '@base-ui/react/dialog';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { post, request } from './catalog';
import { Icon } from './components';
import { guestLibrary, guestSummary, type Library, type LibraryControls, type LibraryCounts } from './library';
import { useToast, ModalToastHost } from './Toast';
import './Account.css';

type Mode = 'signin' | 'create' | 'reset';
type SecurityAction = 'change-password' | 'recovery-code' | 'revoke-recovery-code' | 'revoke-other' | 'delete';
type Action = Mode | SecurityAction | 'signout' | 'migrate';
type SessionResponse = { account: NonNullable<LibraryControls['account']>; library: Partial<Library> };

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      action?: string;
      theme?: 'auto' | 'light' | 'dark';
      callback?: (token: string) => void;
      'expired-callback'?: () => void;
      'error-callback'?: () => void;
    },
  ) => string;
  reset?: (widgetId: string) => void;
  remove?: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

function TurnstileWidget({
  siteKey,
  action = 'signup',
  resetKey,
  onToken,
}: Readonly<{
  siteKey: string;
  action?: string;
  resetKey: number;
  onToken: (token: string) => void;
}>) {
  const hostRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef('');
  const initialResetRef = useRef(resetKey);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;

  useEffect(() => {
    if (!siteKey || typeof document === 'undefined') return;
    let active = true;

    const mount = () => {
      if (!active || !hostRef.current || !window.turnstile) return;
      hostRef.current.innerHTML = '';
      widgetIdRef.current = window.turnstile.render(hostRef.current, {
        sitekey: siteKey,
        action,
        theme: 'dark',
        callback: token => { if (active) onTokenRef.current(token); },
        'expired-callback': () => { if (active) onTokenRef.current(''); },
        'error-callback': () => { if (active) onTokenRef.current(''); },
      });
    };

    if (window.turnstile) {
      mount();
    } else {
      let script = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_SRC}"]`);
      if (!script) {
        script = document.createElement('script');
        script.src = TURNSTILE_SCRIPT_SRC;
        script.async = true;
        script.defer = true;
        document.head.appendChild(script);
      }
      script.addEventListener('load', mount, { once: true });
      return () => {
        active = false;
        script?.removeEventListener('load', mount);
        if (widgetIdRef.current && window.turnstile?.remove) {
          window.turnstile.remove(widgetIdRef.current);
          widgetIdRef.current = '';
        }
      };
    }

    return () => {
      active = false;
      if (widgetIdRef.current && window.turnstile?.remove) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = '';
      }
    };
  }, [siteKey, action]);

  useEffect(() => {
    if (resetKey === initialResetRef.current) return;
    initialResetRef.current = resetKey;
    if (widgetIdRef.current && window.turnstile?.reset) {
      window.turnstile.reset(widgetIdRef.current);
    }
  }, [resetKey]);

  return <div className="af-turnstile-wrap" ref={hostRef} aria-label="Human verification check" />;
}

const modes = {
  signin: { title: 'Sign in to Afterframe', submit: 'Sign in', pending: 'Signing in…' },
  create: { title: 'Create an account', submit: 'Create account', pending: 'Creating your account…' },
  reset: { title: 'Reset your password', submit: 'Reset password', pending: 'Resetting your password…' },
} satisfies Record<Mode, { title: string; submit: string; pending: string }>;

const securityActions = {
  'change-password': {
    label: 'Change password',
    description: 'Update your password and sign out all other devices automatically.',
    pending: 'Updating your password…',
  },
  'recovery-code': {
    label: 'Generate recovery code',
    description: 'This replaces any recovery code you already have. Save the new code somewhere safe.',
    pending: 'Generating your recovery code…',
  },
  'revoke-recovery-code': {
    label: 'Revoke recovery code',
    description: 'Invalidate any active recovery code for your account immediately.',
    pending: 'Revoking your recovery code…',
  },
  'revoke-other': {
    label: 'Sign out other devices',
    description: 'This device will stay signed in. Afterframe will end all your other sessions.',
    pending: 'Signing out other devices…',
  },
  delete: {
    label: 'Delete account',
    description: 'Permanently delete your account, active sessions, and synced library. This cannot be undone.',
    pending: 'Deleting your account…',
  },
} satisfies Record<SecurityAction, { label: string; description: string; pending: string }>;

const usernamePattern = String.raw`[A-Za-z0-9][A-Za-z0-9_\-]{2,29}`;
const openAccountContext = createContext<(invoker: HTMLElement | null) => void>(() => {});

export function useAccountDialog() {
  return useContext(openAccountContext);
}

export function AccountButton({ className, children, label }: Readonly<{ className: string; children: ReactNode; label?: string }>) {
  const openAccount = useAccountDialog();
  return <button type="button" className={className} aria-label={label} aria-haspopup="dialog"
    onClick={event => openAccount(event.currentTarget)}>{children}</button>;
}

function getPendingMessage(pending?: Action): string {
  if (!pending) return '';
  if (pending === 'signout') return 'Signing out…';
  if (pending === 'migrate') return 'Merging browser library…';
  if (Object.hasOwn(securityActions, pending)) return securityActions[pending as SecurityAction].pending;
  return modes[pending as Mode].pending;
}

function buildMigrationSummaryParts(migration: LibraryCounts): string[] {
  return [
    migration.saved ? `${migration.saved} saved` : '',
    migration.watched ? `${migration.watched} watched` : '',
    migration.ratings ? `${migration.ratings} rated` : '',
    migration.progress ? `${migration.progress} playback positions` : '',
    migration.reading ? `${migration.reading} reading positions` : '',
    migration.history ? `${migration.history} history entries` : '',
    migration.folders ? `${migration.folders} folders` : '',
  ].filter(Boolean);
}

function AccountMigrationView({
  migration,
  clearGuestAfterMerge,
  onClearGuestChange,
  pending,
  onMerge,
  onClose,
}: Readonly<{
  migration: LibraryCounts;
  clearGuestAfterMerge: boolean;
  onClearGuestChange: (checked: boolean) => void;
  pending: boolean;
  onMerge: () => void;
  onClose: () => void;
}>) {
  const summaryParts = buildMigrationSummaryParts(migration);
  return (
    <div className="af-account-migrate">
      <h3>Merge browser guest library?</h3>
      <p className="af-meta">
        Found {summaryParts.join(', ')} saved on this browser. Existing items in your account are kept unless the browser copy is newer.
      </p>
      <label className="af-account-check">
        <input type="checkbox" checked={clearGuestAfterMerge} disabled={pending} onChange={event => onClearGuestChange(event.target.checked)} />
        <span>Clear this browser&apos;s guest copy after merging</span>
      </label>
      <div className="af-actions">
        <button type="button" className="af-button af-primary" disabled={pending} onClick={onMerge}>Merge into account</button>
        <button type="button" className="af-button af-secondary" disabled={pending} onClick={onClose}>Skip for now</button>
      </div>
    </div>
  );
}

function AccountSignedInView({
  account,
  controls,
  pending,
  availableGuest,
  confirmation,
  securityPassword,
  newSecurityPassword,
  recoveryCode,
  confirmationHeading,
  onSignOut,
  onStartMigration,
  onRequestConfirmation,
  onSecurityPasswordChange,
  onNewSecurityPasswordChange,
  onConfirmAction,
  onDismissConfirmation,
}: Readonly<{
  account: NonNullable<LibraryControls['account']>;
  controls: LibraryControls;
  pending: boolean;
  availableGuest: LibraryCounts | null;
  confirmation: SecurityAction | undefined;
  securityPassword: string;
  newSecurityPassword: string;
  recoveryCode: string;
  confirmationHeading: RefObject<HTMLHeadingElement | null>;
  onSignOut: () => void;
  onStartMigration: (guest: LibraryCounts) => void;
  onRequestConfirmation: (action: SecurityAction, source: HTMLButtonElement) => void;
  onSecurityPasswordChange: (value: string) => void;
  onNewSecurityPasswordChange: (value: string) => void;
  onConfirmAction: (action: SecurityAction) => void;
  onDismissConfirmation: () => void;
}>) {
  const needsCurrentPassword = confirmation === 'recovery-code' || confirmation === 'change-password' || confirmation === 'delete';
  const confirmDisabled = pending
    || (needsCurrentPassword && securityPassword.length < 8)
    || (confirmation === 'change-password' && newSecurityPassword.length < 8);
  return (
    <>
      <div className="af-account-profile">
        <span className="af-account-avatar" aria-hidden="true">{account.username.slice(0, 1).toUpperCase()}</span>
        <div><h3>{account.username}</h3><Dialog.Description className="af-meta">Manage your account and active sessions.</Dialog.Description></div>
      </div>
      <div className="af-actions">
        <button type="button" className="af-button af-secondary" disabled={pending || controls.libraryBusy} onClick={onSignOut}>Sign out</button>
        {availableGuest && availableGuest.total > 0 && (
          <button type="button" className="af-button af-secondary" disabled={pending} onClick={() => onStartMigration(availableGuest)}>
            Merge {availableGuest.total} guest {availableGuest.total === 1 ? 'item' : 'items'}
          </button>
        )}
        {controls.libraryBusy && <output className="af-meta">Saving your library changes…</output>}
      </div>
      <section className="af-account-security" aria-labelledby="af-account-security">
        <h3 id="af-account-security">Account security</h3>
        <div className="af-actions">
          {(Object.keys(securityActions) as SecurityAction[]).map(action => (
            <button
              className="af-button af-secondary"
              type="button"
              key={action}
              disabled={pending}
              aria-expanded={confirmation === action}
              onClick={event => onRequestConfirmation(action, event.currentTarget)}
            >
              {securityActions[action].label}
            </button>
          ))}
        </div>
        {confirmation && (
          <div className="af-account-confirm">
            <h4 ref={confirmationHeading} tabIndex={-1}>{securityActions[confirmation].label}?</h4>
            <p className="af-meta">{securityActions[confirmation].description}</p>
            {needsCurrentPassword && (
              <label className="af-account-confirm-field">
                <span>Current password</span>
                <input
                  className="af-input"
                  type="password"
                  autoComplete="current-password"
                  minLength={8}
                  maxLength={128}
                  required
                  disabled={pending}
                  value={securityPassword}
                  onChange={event => onSecurityPasswordChange(event.target.value)}
                />
              </label>
            )}
            {confirmation === 'change-password' && (
              <label className="af-account-confirm-field">
                <span>New password</span>
                <input
                  className="af-input"
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  maxLength={128}
                  required
                  disabled={pending}
                  value={newSecurityPassword}
                  onChange={event => onNewSecurityPasswordChange(event.target.value)}
                />
              </label>
            )}
            <div className="af-actions">
              <button
                type="button"
                className="af-button af-primary"
                disabled={confirmDisabled}
                onClick={() => onConfirmAction(confirmation)}
              >
                {securityActions[confirmation].label}
              </button>
              <button type="button" className="af-button af-secondary" disabled={pending} onClick={onDismissConfirmation}>Cancel</button>
            </div>
          </div>
        )}
        {recoveryCode && (
          <div className="af-account-recovery">
            <p>Save this one-time code somewhere safe.</p>
            <output aria-label="Recovery code">{recoveryCode}</output>
          </div>
        )}
      </section>
    </>
  );
}

function AccountAuthForm({
  mode,
  username,
  showPassword,
  error,
  pending,
  libraryBusy,
  turnstileSiteKey,
  turnstileToken,
  turnstileResetKey,
  onTurnstileToken,
  usernameInput,
  onUsernameChange,
  onTogglePassword,
  onSwitchMode,
  onSubmit,
}: Readonly<{
  mode: Mode;
  username: string;
  showPassword: boolean;
  error: string;
  pending: boolean;
  libraryBusy: boolean;
  turnstileSiteKey: string;
  turnstileToken: string;
  turnstileResetKey: number;
  onTurnstileToken: (token: string) => void;
  usernameInput: RefObject<HTMLInputElement | null>;
  onUsernameChange: (value: string) => void;
  onTogglePassword: () => void;
  onSwitchMode: (next: Mode) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const passwordDescribedBy = [mode !== 'signin' ? 'af-account-password-hint' : '', error ? 'af-account-error' : ''].filter(Boolean).join(' ') || undefined;
  return (
    <form className="af-account-form" key={mode} onSubmit={onSubmit}>
      <label htmlFor="af-account-username">Username</label>
      <input ref={usernameInput} id="af-account-username" className="af-input" name="username" type="text"
        autoComplete="username" autoCapitalize="none" spellCheck={false} pattern={usernamePattern}
        minLength={3} maxLength={30} required readOnly={pending} value={username}
        aria-describedby={mode === 'create' ? 'af-account-username-hint' : undefined}
        onChange={event => onUsernameChange(event.target.value)} />
      {mode === 'create' && <p id="af-account-username-hint" className="af-meta">Use 3–30 letters, numbers, underscores or hyphens.</p>}
      {mode === 'reset' && <>
        <label htmlFor="af-account-recovery-code">Recovery code</label>
        <input id="af-account-recovery-code" className="af-input" name="code" type="password"
          autoComplete="one-time-code" autoCapitalize="none" spellCheck={false} minLength={48} maxLength={48}
          pattern="[A-Fa-f0-9]{48}" required readOnly={pending}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? 'af-account-recovery-hint af-account-error' : 'af-account-recovery-hint'} />
        <p id="af-account-recovery-hint" className="af-meta">Enter your 48-character recovery code (letters A–F and numbers 0–9).</p>
      </>}
      <label htmlFor="af-account-password">{mode === 'reset' ? 'New password' : 'Password'}</label>
      <div className="af-account-password">
        <input className="af-input" id="af-account-password" name="password" type={showPassword ? 'text' : 'password'}
          autoComplete={mode === 'signin' ? 'current-password' : 'new-password'} minLength={8} maxLength={128}
          aria-invalid={Boolean(error)}
          aria-describedby={passwordDescribedBy}
          required readOnly={pending} />
        <button className="af-password-toggle" type="button" aria-pressed={showPassword} aria-label="Show password"
          onClick={onTogglePassword}>{showPassword ? 'Hide' : 'Show'}</button>
      </div>
      {mode !== 'signin' && <p id="af-account-password-hint" className="af-meta">Use at least 8 characters.</p>}
      {mode === 'create' && turnstileSiteKey && (
        <TurnstileWidget siteKey={turnstileSiteKey} resetKey={turnstileResetKey} onToken={onTurnstileToken} />
      )}
      {libraryBusy && <output className="af-meta">Saving your library changes…</output>}
      <button
        className="af-button af-primary"
        type="submit"
        disabled={pending || libraryBusy || (mode === 'create' && Boolean(turnstileSiteKey) && !turnstileToken)}
      >
        {modes[mode].submit}
      </button>
      <div className="af-account-links">
        {mode === 'signin' ? <>
          <button type="button" className="af-text-link" disabled={pending} onClick={() => onSwitchMode('create')}>Create an account</button>
          <span className="af-meta" aria-hidden="true">·</span>
          <button type="button" className="af-text-link" disabled={pending} onClick={() => onSwitchMode('reset')}>Use a recovery code</button>
        </> : <button type="button" className="af-text-link" disabled={pending}
          onClick={() => onSwitchMode('signin')}>Back to sign in</button>}
      </div>
    </form>
  );
}

export function AccountProvider({ controls, children }: Readonly<{ controls: LibraryControls; children: ReactNode }>) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('signin');
  const [username, setUsername] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [confirmation, setConfirmation] = useState<SecurityAction>();
  const [securityPassword, setSecurityPassword] = useState('');
  const [newSecurityPassword, setNewSecurityPassword] = useState('');
  const [turnstileSiteKey, setTurnstileSiteKey] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);
  const [pending, setPending] = useState<Action>();
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [migration, setMigration] = useState<LibraryCounts | null>(null);
  const [clearGuestAfterMerge, setClearGuestAfterMerge] = useState(true);
  const { notify } = useToast();
  const invoker = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const usernameInput = useRef<HTMLInputElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const confirmationHeading = useRef<HTMLHeadingElement>(null);
  const securityInvoker = useRef<HTMLButtonElement>(null);
  const restoreSecurityFocus = useRef(false);
  const inFlight = useRef(false);
  const account = controls.account;
  const controlsStateRef = useRef(controls.state);
  const controlsRefreshRef = useRef(controls.refresh);
  controlsStateRef.current = controls.state;
  controlsRefreshRef.current = controls.refresh;

  useEffect(() => {
    if (error) feedback.current?.focus();
  }, [error]);

  useEffect(() => {
    if (open && !account && !confirmation) usernameInput.current?.focus();
  }, [open, mode, account, confirmation]);

  useEffect(() => {
    if (confirmation) confirmationHeading.current?.focus();
  }, [confirmation]);

  useEffect(() => {
    if (!confirmation && !pending && restoreSecurityFocus.current) {
      restoreSecurityFocus.current = false;
      securityInvoker.current?.focus();
    }
  }, [confirmation, pending]);

  useEffect(() => {
    setRecoveryCode('');
    setConfirmation(undefined);
  }, [account?.id]);

  useEffect(() => {
    if (!open || account || turnstileSiteKey) return;
    let active = true;
    void request<{ turnstileSiteKey?: string }>('/api/status')
      .then(info => {
        if (active && typeof info?.turnstileSiteKey === 'string' && info.turnstileSiteKey) {
          setTurnstileSiteKey(info.turnstileSiteKey);
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, [open, account, turnstileSiteKey]);

  const openAccount = useCallback((source: HTMLElement | null) => {
    invoker.current = source;
    restoreSecurityFocus.current = false;
    setMode('signin');
    setUsername('');
    setShowPassword(false);
    setConfirmation(undefined);
    setError('');
    setStatus('');
    setRecoveryCode('');
    setOpen(true);
    if (controlsStateRef.current === 'unavailable') void controlsRefreshRef.current();
  }, []);

  function close() {
    setOpen(false);
    setRecoveryCode('');
    setMigration(null);
  }

  function switchMode(next: Mode) {
    setMode(next);
    setShowPassword(false);
    setTurnstileToken('');
    setTurnstileResetKey(k => k + 1);
    setError('');
    setStatus('');
  }

  async function runAction(action: Action, operation: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(action);
    setError('');
    setStatus('');
    try {
      await operation();
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Afterframe could not complete that action. Try again.');
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controls.libraryBusy) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    void runAction(mode, async () => {
      if (mode === 'reset') {
        await post('/api/account/reset', fields);
        switchMode('signin');
        setStatus('Password reset. Sign in with your new password.');
        return;
      }
      if (mode === 'create' && turnstileSiteKey && !turnstileToken) {
        setError('Complete the verification check and try again.');
        return;
      }
      const payload = mode === 'create' && turnstileToken
        ? { ...fields, 'cf-turnstile-response': turnstileToken, turnstileToken }
        : fields;
      try {
        const session = await post<SessionResponse>(`/api/account/${mode}`, payload);
        controls.updateAccount(session.account, session.library);
        notify({ message: `Signed in as ${session.account.username}.`, tone: 'success' });
        const summary = guestSummary();
        if (summary.total > 0) {
          setMigration(summary);
          setClearGuestAfterMerge(true);
        } else {
          close();
        }
      } catch (error_) {
        if (mode === 'create' && turnstileSiteKey) {
          setTurnstileToken('');
          setTurnstileResetKey(k => k + 1);
        }
        throw error_;
      }
    });
  }

  function mergeGuestLibrary() {
    void runAction('migrate', async () => {
      const result = await controls.importLibrary(guestLibrary(), { clearGuest: clearGuestAfterMerge });
      const itemWord = result.totalImported === 1 ? 'item' : 'items';
      const message = result.totalImported > 0
        ? `Merged ${result.totalImported} browser ${itemWord} into your account.`
        : 'Your account already has the latest version of those items.';
      notify({ message, tone: 'success' });
      close();
    });
  }

  function signOut() {
    if (controls.libraryBusy) return;
    const previousId = account?.id;
    void runAction('signout', async () => {
      await post('/api/account/signout', {});
      try {
        if (previousId != null) localStorage.removeItem(`afterframe.pendingPlayback.${previousId}`);
        localStorage.removeItem('afterframe.recentSearches');
        localStorage.removeItem('afterframe.animeShowAudio');
      } catch { /* ignore */ }
      controls.updateAccount(null, null);
      notify('Signed out.');
      close();
    });
  }

  function dismissConfirmation() {
    restoreSecurityFocus.current = true;
    setSecurityPassword('');
    setNewSecurityPassword('');
    setConfirmation(undefined);
  }

  function performSecurityAction(action: SecurityAction) {
    if ((action === 'recovery-code' || action === 'change-password' || action === 'delete') && securityPassword.length < 8) {
      setError('Enter your current password to continue.');
      return;
    }
    if (action === 'change-password' && newSecurityPassword.length < 8) {
      setError('Enter a new password of at least 8 characters.');
      return;
    }
    const previousId = account?.id;
    void runAction(action, async () => {
      let payload: Record<string, unknown> = {};
      if (action === 'recovery-code' || action === 'delete') payload = { password: securityPassword };
      else if (action === 'change-password') payload = { currentPassword: securityPassword, newPassword: newSecurityPassword };
      const result = await post<{ code?: string }>(`/api/account/${action}`, payload);
      if (action === 'delete') {
        try {
          if (previousId != null) localStorage.removeItem(`afterframe.pendingPlayback.${previousId}`);
          localStorage.removeItem('afterframe.recentSearches');
          localStorage.removeItem('afterframe.animeShowAudio');
        } catch { /* ignore */ }
        controls.updateAccount(null, null);
        notify('Account deleted.');
        dismissConfirmation();
        close();
        return;
      }
      if (action === 'recovery-code' && result.code) setRecoveryCode(result.code);
      if (action === 'revoke-recovery-code') setRecoveryCode('');
      const messages: Record<Exclude<SecurityAction, 'delete'>, string> = {
        'change-password': 'Password updated and other devices signed out.',
        'recovery-code': 'Recovery code generated.',
        'revoke-recovery-code': 'Recovery code revoked.',
        'revoke-other': 'Other devices are signed out.',
      };
      setStatus(messages[action]);
      dismissConfirmation();
    });
  }

  const verifying = controls.state === 'loading';
  const pendingMessage = getPendingMessage(pending);
  const availableGuest = account && !migration ? guestSummary() : null;
  const isBusy = Boolean(pending);

  let dialogBody: ReactNode;
  if (verifying) {
    dialogBody = <output className="af-meta">Checking your session…</output>;
  } else if (account && migration) {
    dialogBody = (
      <AccountMigrationView
        migration={migration}
        clearGuestAfterMerge={clearGuestAfterMerge}
        onClearGuestChange={setClearGuestAfterMerge}
        pending={isBusy}
        onMerge={mergeGuestLibrary}
        onClose={close}
      />
    );
  } else if (account) {
    dialogBody = (
      <AccountSignedInView
        account={account}
        controls={controls}
        pending={isBusy}
        availableGuest={availableGuest}
        confirmation={confirmation}
        securityPassword={securityPassword}
        newSecurityPassword={newSecurityPassword}
        recoveryCode={recoveryCode}
        confirmationHeading={confirmationHeading}
        onSignOut={signOut}
        onStartMigration={guest => { setMigration(guest); setClearGuestAfterMerge(true); }}
        onRequestConfirmation={(action, source) => {
          securityInvoker.current = source;
          setStatus('');
          setError('');
          setSecurityPassword('');
          setNewSecurityPassword('');
          setConfirmation(action);
        }}
        onSecurityPasswordChange={setSecurityPassword}
        onNewSecurityPasswordChange={setNewSecurityPassword}
        onConfirmAction={performSecurityAction}
        onDismissConfirmation={dismissConfirmation}
      />
    );
  } else {
    dialogBody = (
      <AccountAuthForm
        mode={mode}
        username={username}
        showPassword={showPassword}
        error={error}
        pending={isBusy}
        libraryBusy={controls.libraryBusy}
        turnstileSiteKey={turnstileSiteKey}
        turnstileToken={turnstileToken}
        turnstileResetKey={turnstileResetKey}
        onTurnstileToken={setTurnstileToken}
        usernameInput={usernameInput}
        onUsernameChange={setUsername}
        onTogglePassword={() => setShowPassword(value => !value)}
        onSwitchMode={switchMode}
        onSubmit={submit}
      />
    );
  }

  return <openAccountContext.Provider value={openAccount}>
    {children}
    <Dialog.Root open={open} onOpenChange={next => { if (!next && !inFlight.current) close(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="af-scrim" />
        <Dialog.Popup className="af-modal af-modal-structured af-account-modal"
          initialFocus={() => usernameInput.current ?? closeButton.current}
          finalFocus={() => invoker.current?.isConnected ? invoker.current : document.getElementById('main')}>
          <header className="af-account-heading">
            <Dialog.Title>{account || verifying ? 'Account' : modes[mode].title}</Dialog.Title>
            <Dialog.Close ref={closeButton} className="af-icon-button" aria-label="Close account dialog"
              aria-disabled={isBusy}><Icon name="close" /></Dialog.Close>
          </header>
          <div className="af-account-content">
            {dialogBody}
            {error && <p id="af-account-error" className="af-account-feedback" role="alert" tabIndex={-1} ref={feedback}><span className="sr-only">Error: </span>{error}</p>}
            {(pendingMessage || status) && <output className="af-account-feedback af-meta">{pendingMessage || status}</output>}
          </div>
          <ModalToastHost />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  </openAccountContext.Provider>;
}
