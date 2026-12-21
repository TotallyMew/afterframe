import { Dialog } from '@base-ui/react/dialog';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { post, request } from './catalog';
import { Icon } from './components';
import {
  accountDisplayName,
  accountInitial,
  buildLibraryExport,
  clearAccountLocalData,
  countLibraryEntries,
  guestLibrary,
  guestSummary,
  parseLibraryImport,
  type Account,
  type AvatarColor,
  type Library,
  type LibraryControls,
  type LibraryCounts,
} from './library';
import { clearOfflineReading, clearPendingPlayback } from './offline-reading';
import { ModalToastHost, useToast } from './Toast';
import './Account.css';

type Mode = 'signin' | 'create' | 'reset';
type ProfileTabKey = 'profile' | 'security' | 'data';
type SecurityAction = 'change-password' | 'recovery-code' | 'revoke-recovery-code' | 'revoke-other' | 'clear-library' | 'delete';
type Action = Mode | SecurityAction | 'signout' | 'migrate' | 'profile' | 'revoke-session' | 'import-file';

interface SessionResponse {
  account: Account;
  library: Partial<Library>;
  recoveryCode?: string;
  recoveryExpiresAt?: number;
}

interface ActiveSession {
  id: string;
  device: string;
  createdAt: number | null;
  lastSeen: number | null;
  expires: number;
  current: boolean;
}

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
const usernamePattern = String.raw`[A-Za-z0-9][A-Za-z0-9_\-]{2,29}`;
const usernameRegex = /^[A-Za-z0-9][A-Za-z0-9_-]{2,29}$/;

const AVATAR_COLOR_OPTIONS: readonly { value: AvatarColor; label: string }[] = [
  { value: 'ember', label: 'Ember' },
  { value: 'gold', label: 'Gold' },
  { value: 'sage', label: 'Sage' },
  { value: 'steel', label: 'Steel' },
  { value: 'slate', label: 'Slate' },
];

const modes = {
  signin: {
    title: 'Sign in to Afterframe',
    subtitle: 'Pick up your synced library, playback positions, reader settings, and release alerts.',
    submit: 'Sign in',
    pending: 'Signing in…',
  },
  create: {
    title: 'Create an account',
    subtitle: 'Sync your library, playback progress, reader settings, and release notifications across devices. No email required.',
    submit: 'Create account',
    pending: 'Creating your account…',
  },
  reset: {
    title: 'Reset your password',
    subtitle: 'Enter your username and 48-character recovery code to set a new password and sign out all devices.',
    submit: 'Reset password',
    pending: 'Resetting your password…',
  },
} satisfies Record<Mode, { title: string; subtitle: string; submit: string; pending: string }>;

const securityActions = {
  'change-password': {
    label: 'Change password',
    description: 'Update your password and sign out all other devices automatically.',
    pending: 'Updating your password…',
  },
  'recovery-code': {
    label: 'Generate recovery code',
    description: 'Creates a fresh 180-day one-time recovery code and replaces any previous code.',
    pending: 'Generating your recovery code…',
  },
  'revoke-recovery-code': {
    label: 'Revoke recovery code',
    description: 'Invalidate your active recovery code immediately. You will not be able to reset a forgotten password until you generate a new one.',
    pending: 'Revoking your recovery code…',
  },
  'revoke-other': {
    label: 'Sign out other devices',
    description: 'This device will stay signed in. Afterframe will end all your other active sessions.',
    pending: 'Signing out other devices…',
  },
  'clear-library': {
    label: 'Clear synced library',
    description: 'Remove all saved titles, watch history, ratings, folders, and notes from your account. Your account stays active.',
    pending: 'Clearing your synced library…',
  },
  delete: {
    label: 'Delete account',
    description: 'Permanently delete your account, active sessions, and synced library. This cannot be undone.',
    pending: 'Deleting your account…',
  },
} satisfies Record<SecurityAction, { label: string; description: string; pending: string }>;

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
  if (pending === 'profile') return 'Saving profile…';
  if (pending === 'revoke-session') return 'Revoking session…';
  if (pending === 'import-file') return 'Importing library backup…';
  if (Object.hasOwn(securityActions, pending)) return securityActions[pending as SecurityAction].pending;
  return modes[pending as Mode].pending;
}

function passwordStrength(password: string): { level: 0 | 1 | 2 | 3 | 4; label: string } {
  if (!password) return { level: 0, label: 'Use at least 8 characters' };
  if (password.length < 8) return { level: 1, label: 'Too short (8+ characters)' };
  let score = 1;
  if (password.length >= 12) score++;
  const classes = [/[a-z]/.test(password), /[A-Z]/.test(password), /\d/.test(password), /[^A-Za-z0-9]/.test(password)].filter(Boolean).length;
  if (classes >= 2) score++;
  if (classes >= 3 && password.length >= 10 || password.length >= 16) score++;
  const clamped = Math.min(4, Math.max(1, score)) as 1 | 2 | 3 | 4;
  const labels: Record<1 | 2 | 3 | 4, string> = { 1: 'Weak', 2: 'Fair', 3: 'Good', 4: 'Strong' };
  return { level: clamped, label: labels[clamped] };
}

function PasswordStrengthBar({ password }: Readonly<{ password: string }>) {
  const { level, label } = passwordStrength(password);
  return (
    <div className="af-password-strength" data-level={level} aria-live="polite">
      <div className="af-password-strength-bars" aria-hidden="true">
        <span /><span /><span /><span />
      </div>
      <div className="af-password-strength-meta">
        <span>Password strength: <strong>{label}</strong></span>
        <span>{password.length}/128</span>
      </div>
    </div>
  );
}

function formatDateShort(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

function formatMonthYear(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 7);
  }
}

function formatRelativeTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return 'Unknown';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 7 * 86400) return `${Math.floor(diffSec / 86400)}d ago`;
  return formatDateShort(ts);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
    migration.notes ? `${migration.notes} notes` : '',
    migration.rewatches ? `${migration.rewatches} rewatches` : '',
    migration.smartFolders ? `${migration.smartFolders} smart folders` : '',
    migration.preferences ? `${migration.preferences} preferences` : '',
  ].filter(Boolean);
}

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
  const [widgetError, setWidgetError] = useState('');
  const [reloadAttempt, setReloadAttempt] = useState(0);

  useEffect(() => {
    if (!siteKey || typeof document === 'undefined') return;
    let active = true;
    setWidgetError('');

    const mount = () => {
      if (!active || !hostRef.current || !window.turnstile) return;
      setWidgetError('');
      hostRef.current.innerHTML = '';
      widgetIdRef.current = window.turnstile.render(hostRef.current, {
        sitekey: siteKey,
        action,
        theme: 'dark',
        callback: token => { if (active) { setWidgetError(''); onTokenRef.current(token); } },
        'expired-callback': () => { if (active) { setWidgetError('Verification expired. Please check the box again.'); onTokenRef.current(''); } },
        'error-callback': () => { if (active) { setWidgetError('Verification check failed. Retry below.'); onTokenRef.current(''); } },
      });
    };

    let script: HTMLScriptElement | null = null;
    const onScriptError = () => {
      script?.remove();
      if (active) {
        onTokenRef.current('');
        setWidgetError('Verification widget could not load. Check your connection and retry.');
      }
    };

    if (window.turnstile) {
      mount();
    } else {
      script = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_SRC}"]`);
      if (!script) {
        script = document.createElement('script');
        script.src = TURNSTILE_SCRIPT_SRC;
        script.async = true;
        script.defer = true;
        document.head.appendChild(script);
      }
      script.addEventListener('load', mount, { once: true });
      script.addEventListener('error', onScriptError, { once: true });
      return () => {
        active = false;
        script?.removeEventListener('load', mount);
        script?.removeEventListener('error', onScriptError);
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
  }, [siteKey, action, reloadAttempt]);

  useEffect(() => {
    if (resetKey === initialResetRef.current) return;
    initialResetRef.current = resetKey;
    if (widgetIdRef.current && window.turnstile?.reset) {
      window.turnstile.reset(widgetIdRef.current);
    }
  }, [resetKey]);

  return (
    <div className="af-turnstile-wrap" aria-label="Human verification check">
      <div ref={hostRef} />
      {widgetError && (
        <p className="af-account-field-error" role="alert">
          {widgetError}{' '}
          <button type="button" className="af-text-link" onClick={() => setReloadAttempt(a => a + 1)}>
            Retry
          </button>
        </p>
      )}
    </div>
  );
}

function RecoveryCodeVault({
  username,
  code,
  expiresAt,
  heading = 'Save this one-time recovery code somewhere safe.',
}: Readonly<{
  username: string;
  code: string;
  expiresAt?: number | null;
  heading?: string;
}>) {
  const [copied, setCopied] = useState(false);

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch { /* Fallback: user can select text inside output */ }
  }

  function downloadCode() {
    const expiryLine = expiresAt ? `Expires: ${formatDateShort(expiresAt)}\n` : '';
    const content = `Afterframe Account Recovery Code\nUsername: ${username}\n${expiryLine}\nRecovery code:\n${code}\n\nKeep this file offline or in a password manager. This code can be used once to reset your password.\n`;
    triggerDownload(`afterframe-recovery-${username}.txt`, content, 'text/plain;charset=utf-8');
  }

  return (
    <div className="af-account-recovery">
      <p>
        <strong>{heading}</strong>
        {expiresAt ? ` Valid until ${formatDateShort(expiresAt)}.` : ''}
      </p>
      <output className="af-account-recovery-code" aria-label="Recovery code">{code}</output>
      <div className="af-actions">
        <button type="button" className="af-button af-secondary af-control-compact" onClick={() => void copyCode()}>
          {copied ? 'Copied' : 'Copy code'}
        </button>
        <button type="button" className="af-button af-secondary af-control-compact" onClick={downloadCode}>
          Download .txt
        </button>
      </div>
    </div>
  );
}

function AccountOnboardingView({
  username,
  code,
  expiresAt,
  onContinue,
}: Readonly<{
  username: string;
  code: string;
  expiresAt?: number | null;
  onContinue: () => void;
}>) {
  return (
    <div className="af-account-onboarding">
      <div>
        <h3>Welcome, {username}</h3>
        <p className="af-meta">
          Afterframe accounts don&apos;t require an email address. Save this one-time recovery code now — it&apos;s the only way to regain access if you forget your password.
        </p>
      </div>
      <RecoveryCodeVault username={username} code={code} expiresAt={expiresAt} heading="Your account recovery code" />
      <div className="af-actions">
        <button type="button" className="af-button af-primary" onClick={onContinue}>
          I saved my code — continue
        </button>
      </div>
    </div>
  );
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

function AccountAuthForm({
  mode,
  username,
  password,
  confirmPassword,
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
  onPasswordChange,
  onConfirmPasswordChange,
  onTogglePassword,
  onSwitchMode,
  onSubmit,
}: Readonly<{
  mode: Mode;
  username: string;
  password: string;
  confirmPassword: string;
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
  onPasswordChange: (value: string) => void;
  onConfirmPasswordChange: (value: string) => void;
  onTogglePassword: () => void;
  onSwitchMode: (next: Mode) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const needsConfirm = mode === 'create' || mode === 'reset';
  const trimmedUsername = username.trim();
  const usernameInvalid = mode === 'create' && trimmedUsername.length > 0 && !usernameRegex.test(trimmedUsername);
  const passwordMismatch = needsConfirm && confirmPassword.length > 0 && password !== confirmPassword;
  const passwordDescribedBy = [mode !== 'signin' ? 'af-account-password-hint' : '', error ? 'af-account-error' : ''].filter(Boolean).join(' ') || undefined;

  return (
    <div className="af-account-auth">
      {mode !== 'reset' && (
        <div className="af-account-mode-switch" role="group" aria-label="Account mode">
          <button type="button" aria-pressed={mode === 'signin'} disabled={pending} onClick={() => onSwitchMode('signin')}>
            Sign in
          </button>
          <button type="button" aria-pressed={mode === 'create'} disabled={pending} onClick={() => onSwitchMode('create')}>
            Create account
          </button>
        </div>
      )}
      <p className="af-account-intro">{modes[mode].subtitle}</p>
      <form className="af-account-form" key={mode} onSubmit={onSubmit}>
        <label htmlFor="af-account-username">Username</label>
        <input
          ref={usernameInput}
          id="af-account-username"
          className="af-input"
          name="username"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          pattern={usernamePattern}
          minLength={3}
          maxLength={30}
          required
          readOnly={pending}
          value={username}
          aria-invalid={usernameInvalid || undefined}
          aria-describedby={mode === 'create' ? 'af-account-username-hint' : undefined}
          onChange={event => onUsernameChange(event.target.value)}
        />
        {mode === 'create' && (
          <p id="af-account-username-hint" className={usernameInvalid ? 'af-account-field-error' : 'af-meta'}>
            Use 3–30 letters, numbers, underscores, or hyphens (start with a letter or number).
          </p>
        )}

        {mode === 'reset' && (
          <>
            <label htmlFor="af-account-recovery-code">Recovery code</label>
            <input
              id="af-account-recovery-code"
              className="af-input"
              name="code"
              type="text"
              autoComplete="one-time-code"
              autoCapitalize="none"
              spellCheck={false}
              minLength={48}
              maxLength={48}
              pattern="[A-Fa-f0-9]{48}"
              placeholder="48-character hex recovery code"
              required
              readOnly={pending}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'af-account-recovery-hint af-account-error' : 'af-account-recovery-hint'}
            />
            <p id="af-account-recovery-hint" className="af-meta">Enter your 48-character recovery code (letters A–F and numbers 0–9).</p>
          </>
        )}

        <label htmlFor="af-account-password">{mode === 'reset' ? 'New password' : 'Password'}</label>
        <div className="af-account-password">
          <input
            className="af-input"
            id="af-account-password"
            name="password"
            type={showPassword ? 'text' : 'password'}
            autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
            minLength={8}
            maxLength={128}
            value={password}
            onChange={event => onPasswordChange(event.target.value)}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={passwordDescribedBy}
            required
            readOnly={pending}
          />
          <button
            className="af-password-toggle"
            type="button"
            aria-pressed={showPassword}
            aria-label={showPassword ? 'Hide password' : 'Show password'}
            onClick={onTogglePassword}
          >
            {showPassword ? 'Hide' : 'Show'}
          </button>
        </div>

        {mode !== 'signin' && (
          <div id="af-account-password-hint">
            <PasswordStrengthBar password={password} />
          </div>
        )}

        {needsConfirm && (
          <>
            <label htmlFor="af-account-password-confirm">
              {mode === 'reset' ? 'Confirm new password' : 'Confirm password'}
            </label>
            <input
              className="af-input"
              id="af-account-password-confirm"
              name="confirmPassword"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              minLength={8}
              maxLength={128}
              value={confirmPassword}
              onChange={event => onConfirmPasswordChange(event.target.value)}
              aria-invalid={passwordMismatch || undefined}
              aria-describedby={passwordMismatch ? 'af-account-mismatch' : undefined}
              required
              readOnly={pending}
            />
            {passwordMismatch && (
              <p id="af-account-mismatch" className="af-account-field-error">Passwords do not match.</p>
            )}
          </>
        )}

        {mode === 'create' && turnstileSiteKey && (
          <TurnstileWidget siteKey={turnstileSiteKey} resetKey={turnstileResetKey} onToken={onTurnstileToken} />
        )}

        {libraryBusy && <output className="af-meta">Saving your library changes…</output>}

        <button
          className="af-button af-primary"
          type="submit"
          disabled={
            pending
            || libraryBusy
            || usernameInvalid
            || passwordMismatch
            || (needsConfirm && confirmPassword !== password)
            || (mode === 'create' && Boolean(turnstileSiteKey) && !turnstileToken)
          }
        >
          {modes[mode].submit}
        </button>

        <div className="af-account-links">
          {mode === 'signin' && (
            <button type="button" className="af-text-link" disabled={pending} onClick={() => onSwitchMode('reset')}>
              Forgot password? Use a recovery code
            </button>
          )}
          {mode === 'create' && (
            <span className="af-meta">A one-time recovery code is generated automatically after sign-up.</span>
          )}
          {mode === 'reset' && (
            <button type="button" className="af-text-link" disabled={pending} onClick={() => onSwitchMode('signin')}>
              Back to sign in
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

function ProfileTab({
  account,
  controls,
  pending,
  onSaveProfile,
  onRenameUsername,
}: Readonly<{
  account: Account;
  controls: LibraryControls;
  pending: boolean;
  onSaveProfile: (displayName: string, avatarColor: AvatarColor) => Promise<void>;
  onRenameUsername: (nextUsername: string, password: string) => Promise<boolean>;
}>) {
  const [displayName, setDisplayName] = useState(account.displayName || '');
  const [avatarColor, setAvatarColor] = useState<AvatarColor>(account.avatarColor || 'ember');
  const [renaming, setRenaming] = useState(false);
  const [nextUsername, setNextUsername] = useState(account.username);
  const [renamePassword, setRenamePassword] = useState('');

  useEffect(() => {
    setDisplayName(account.displayName || '');
    setAvatarColor(account.avatarColor || 'ember');
    setNextUsername(account.username);
  }, [account.displayName, account.avatarColor, account.username]);

  const profileDirty = displayName.trim() !== (account.displayName || '') || avatarColor !== (account.avatarColor || 'ember');
  const savedCount = Object.keys(controls.library.saved).length;
  const watchedCount = Object.keys(controls.library.watched).length;
  const ratingsCount = Object.keys(controls.library.ratings).filter(k => !k.includes('/')).length;
  const notesAndFolders = Object.keys(controls.library.folders ?? {}).length
    + Object.keys(controls.library.smartFolders ?? {}).length
    + Object.keys(controls.library.notes ?? {}).length;

  const storage = account.storage;
  const bytesRatio = storage && storage.maxBytes > 0 ? Math.min(1, storage.bytes / storage.maxBytes) : 0;
  const rowsRatio = storage && storage.maxRows > 0 ? Math.min(1, storage.rows / storage.maxRows) : 0;
  const fillPct = Math.max(storage && storage.rows > 0 ? 2 : 0, Math.round(Math.max(bytesRatio, rowsRatio) * 100));
  const fillTone = fillPct >= 85 ? 'is-high' : fillPct >= 65 ? 'is-warn' : '';

  const trimmedRename = nextUsername.trim();
  const renameValid = usernameRegex.test(trimmedRename) && trimmedRename !== account.username && renamePassword.length >= 8;

  return (
    <div className="af-account-panel" role="tabpanel" aria-label="Profile settings">
      <section className="af-account-card">
        <div className="af-account-section-head">
          <h4>Identity &amp; appearance</h4>
        </div>
        <form
          className="af-account-form"
          onSubmit={event => {
            event.preventDefault();
            if (!profileDirty || pending) return;
            void onSaveProfile(displayName.trim(), avatarColor);
          }}
        >
          <label htmlFor="af-profile-display-name">Display name</label>
          <input
            id="af-profile-display-name"
            className="af-input"
            type="text"
            maxLength={40}
            placeholder={account.username}
            disabled={pending}
            value={displayName}
            onChange={event => setDisplayName(event.target.value)}
          />
          <p className="af-meta">Shown in the header and Watch Party rooms. Leave blank to use @{account.username}.</p>

          <span id="af-avatar-color-label" className="af-account-group-label">Avatar accent</span>
          <div className="af-avatar-swatches" role="group" aria-labelledby="af-avatar-color-label">
            {AVATAR_COLOR_OPTIONS.map(option => (
              <button
                key={option.value}
                type="button"
                className="af-avatar-swatch"
                aria-pressed={avatarColor === option.value}
                disabled={pending}
                onClick={() => setAvatarColor(option.value)}
              >
                <span className="af-avatar-swatch-dot" data-color={option.value} aria-hidden="true" />
                <span>{option.label}</span>
              </button>
            ))}
          </div>

          <div className="af-actions" style={{ marginTop: 'var(--af-space-2)' }}>
            <button type="submit" className="af-button af-primary af-control-compact" disabled={pending || !profileDirty}>
              Save profile
            </button>
            <button
              type="button"
              className="af-button af-secondary af-control-compact"
              disabled={pending}
              aria-expanded={renaming}
              onClick={() => {
                setRenaming(v => !v);
                setNextUsername(account.username);
                setRenamePassword('');
              }}
            >
              {renaming ? 'Cancel rename' : 'Change username'}
            </button>
          </div>
        </form>

        {renaming && (
          <form
            className="af-account-confirm"
            onSubmit={event => {
              event.preventDefault();
              if (!renameValid || pending) return;
              void onRenameUsername(trimmedRename, renamePassword).then(ok => {
                if (ok) {
                  setRenaming(false);
                  setRenamePassword('');
                }
              });
            }}
          >
            <h4>Change username</h4>
            <p className="af-meta">Your sign-in handle changes immediately across all devices.</p>
            <label className="af-account-confirm-field">
              <span>New username</span>
              <input
                className="af-input"
                type="text"
                minLength={3}
                maxLength={30}
                pattern={usernamePattern}
                autoCapitalize="none"
                spellCheck={false}
                required
                disabled={pending}
                value={nextUsername}
                onChange={event => setNextUsername(event.target.value)}
              />
            </label>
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
                value={renamePassword}
                onChange={event => setRenamePassword(event.target.value)}
              />
            </label>
            <div className="af-actions">
              <button type="submit" className="af-button af-primary af-control-compact" disabled={pending || !renameValid}>
                Update username
              </button>
            </div>
          </form>
        )}
      </section>

      <section className="af-account-card">
        <div className="af-account-section-head">
          <h4>Synced library</h4>
          <span className="af-account-badge is-active">Cloud sync active</span>
        </div>
        <div className="af-account-stats-grid">
          <div className="af-account-stat">
            <strong>{savedCount.toLocaleString()}</strong>
            <span>Saved</span>
          </div>
          <div className="af-account-stat">
            <strong>{watchedCount.toLocaleString()}</strong>
            <span>Watched</span>
          </div>
          <div className="af-account-stat">
            <strong>{ratingsCount.toLocaleString()}</strong>
            <span>Ratings</span>
          </div>
          <div className="af-account-stat">
            <strong>{notesAndFolders.toLocaleString()}</strong>
            <span>Lists &amp; notes</span>
          </div>
        </div>
        {storage && (
          <div className="af-storage-meter">
            <div className="af-storage-meter-head">
              <span>Account storage</span>
              <span>
                {formatBytes(storage.bytes)} / {formatBytes(storage.maxBytes)} · {storage.rows.toLocaleString()} / {storage.maxRows.toLocaleString()} records
              </span>
            </div>
            <div className="af-storage-track" role="progressbar" aria-valuenow={fillPct} aria-valuemin={0} aria-valuemax={100} aria-label="Account storage usage">
              <div className={`af-storage-fill ${fillTone}`} style={{ width: `${fillPct}%` }} />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function SecurityTab({
  account,
  sessions,
  sessionsLoading,
  pending,
  confirmation,
  securityPassword,
  newSecurityPassword,
  confirmNewPassword,
  recoveryCode,
  recoveryExpiresAt,
  confirmationHeading,
  onRequestConfirmation,
  onSecurityPasswordChange,
  onNewSecurityPasswordChange,
  onConfirmNewPasswordChange,
  onConfirmAction,
  onDismissConfirmation,
  onRevokeSession,
}: Readonly<{
  account: Account;
  sessions: ActiveSession[];
  sessionsLoading: boolean;
  pending: boolean;
  confirmation: SecurityAction | undefined;
  securityPassword: string;
  newSecurityPassword: string;
  confirmNewPassword: string;
  recoveryCode: string;
  recoveryExpiresAt: number | null;
  confirmationHeading: RefObject<HTMLHeadingElement | null>;
  onRequestConfirmation: (action: SecurityAction, source: HTMLButtonElement) => void;
  onSecurityPasswordChange: (value: string) => void;
  onNewSecurityPasswordChange: (value: string) => void;
  onConfirmNewPasswordChange: (value: string) => void;
  onConfirmAction: (action: SecurityAction) => void;
  onDismissConfirmation: () => void;
  onRevokeSession: (sessionId: string) => void;
}>) {
  const needsCurrentPassword = confirmation === 'recovery-code' || confirmation === 'change-password';
  const changeMismatch = confirmation === 'change-password' && confirmNewPassword.length > 0 && newSecurityPassword !== confirmNewPassword;
  const confirmDisabled = pending
    || (needsCurrentPassword && securityPassword.length < 8)
    || (confirmation === 'change-password' && (newSecurityPassword.length < 8 || confirmNewPassword !== newSecurityPassword));

  const recoveryActive = Boolean(account.recoveryCode?.active || recoveryCode);
  const effectiveRecoveryExpiry = recoveryExpiresAt ?? account.recoveryCode?.expiresAt ?? null;
  const otherSessionsCount = sessions.filter(s => !s.current).length;

  return (
    <div className="af-account-panel" role="tabpanel" aria-label="Account security">
      <section className="af-account-card">
        <div className="af-account-section-head">
          <h4>Active sessions</h4>
          <span className="af-account-badge">
            {sessions.length || account.sessionCount || 1} active
          </span>
        </div>
        {sessionsLoading && sessions.length === 0 ? (
          <output className="af-meta">Loading active sessions…</output>
        ) : (
          <ul className="af-sessions-list">
            {sessions.map(sess => (
              <li key={sess.id} className="af-session-row">
                <div className="af-session-info">
                  <div className="af-session-title">
                    <span>{sess.device}</span>
                    {sess.current && <span className="af-account-badge is-current">This device</span>}
                  </div>
                  <span className="af-session-meta">
                    Active {formatRelativeTime(sess.lastSeen)}
                    {sess.createdAt ? ` · Signed in ${formatDateShort(sess.createdAt)}` : ''}
                  </span>
                </div>
                {!sess.current && (
                  <button
                    type="button"
                    className="af-button af-secondary af-control-compact"
                    disabled={pending}
                    onClick={() => onRevokeSession(sess.id)}
                  >
                    Revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {otherSessionsCount > 0 && (
          <div className="af-actions">
            <button
              type="button"
              className="af-button af-secondary af-control-compact"
              disabled={pending}
              aria-expanded={confirmation === 'revoke-other'}
              onClick={event => onRequestConfirmation('revoke-other', event.currentTarget)}
            >
              Sign out all other devices ({otherSessionsCount})
            </button>
          </div>
        )}
      </section>

      <section className="af-account-card">
        <div className="af-account-section-head">
          <h4>Recovery code</h4>
          <span className={`af-account-badge ${recoveryActive ? 'is-active' : 'is-warn'}`}>
            {recoveryActive
              ? (effectiveRecoveryExpiry ? `Active · expires ${formatDateShort(effectiveRecoveryExpiry)}` : 'Active')
              : 'Not configured'}
          </span>
        </div>
        <p className="af-meta">
          Use a one-time recovery code to reset your password if you ever get locked out.
        </p>
        <div className="af-actions">
          <button
            type="button"
            className="af-button af-secondary af-control-compact"
            disabled={pending}
            aria-expanded={confirmation === 'recovery-code'}
            onClick={event => onRequestConfirmation('recovery-code', event.currentTarget)}
          >
            {recoveryActive ? 'Rotate recovery code' : 'Generate recovery code'}
          </button>
          {recoveryActive && (
            <button
              type="button"
              className="af-button af-secondary af-control-compact"
              disabled={pending}
              aria-expanded={confirmation === 'revoke-recovery-code'}
              onClick={event => onRequestConfirmation('revoke-recovery-code', event.currentTarget)}
            >
              Revoke code
            </button>
          )}
        </div>
        {recoveryCode && (
          <RecoveryCodeVault username={account.username} code={recoveryCode} expiresAt={recoveryExpiresAt} />
        )}
      </section>

      <section className="af-account-card">
        <div className="af-account-section-head">
          <h4>Password</h4>
        </div>
        <p className="af-meta">Updating your password signs out all other devices automatically.</p>
        <div className="af-actions">
          <button
            type="button"
            className="af-button af-secondary af-control-compact"
            disabled={pending}
            aria-expanded={confirmation === 'change-password'}
            onClick={event => onRequestConfirmation('change-password', event.currentTarget)}
          >
            Change password
          </button>
        </div>
      </section>

      {confirmation && ['change-password', 'recovery-code', 'revoke-recovery-code', 'revoke-other'].includes(confirmation) && (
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
            <>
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
              <PasswordStrengthBar password={newSecurityPassword} />
              <label className="af-account-confirm-field">
                <span>Confirm new password</span>
                <input
                  className="af-input"
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  maxLength={128}
                  required
                  disabled={pending}
                  value={confirmNewPassword}
                  aria-invalid={changeMismatch || undefined}
                  onChange={event => onConfirmNewPasswordChange(event.target.value)}
                />
              </label>
              {changeMismatch && <p className="af-account-field-error">New passwords do not match.</p>}
            </>
          )}
          <div className="af-actions">
            <button
              type="button"
              className="af-button af-primary af-control-compact"
              disabled={confirmDisabled}
              onClick={() => onConfirmAction(confirmation)}
            >
              {securityActions[confirmation].label}
            </button>
            <button type="button" className="af-button af-secondary af-control-compact" disabled={pending} onClick={onDismissConfirmation}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function DataTab({
  account,
  controls,
  pending,
  confirmation,
  securityPassword,
  keepPrefsOnClear,
  confirmationHeading,
  onRequestConfirmation,
  onSecurityPasswordChange,
  onKeepPrefsChange,
  onConfirmAction,
  onDismissConfirmation,
  onExportJson,
  onImportJson,
}: Readonly<{
  account: Account;
  controls: LibraryControls;
  pending: boolean;
  confirmation: SecurityAction | undefined;
  securityPassword: string;
  keepPrefsOnClear: boolean;
  confirmationHeading: RefObject<HTMLHeadingElement | null>;
  onRequestConfirmation: (action: SecurityAction, source: HTMLButtonElement) => void;
  onSecurityPasswordChange: (value: string) => void;
  onKeepPrefsChange: (checked: boolean) => void;
  onConfirmAction: (action: SecurityAction) => void;
  onDismissConfirmation: () => void;
  onExportJson: () => void;
  onImportJson: (payload: Partial<Library>) => Promise<boolean>;
}>) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importCandidate, setImportCandidate] = useState<{ filename: string; library: Partial<Library>; counts: LibraryCounts } | null>(null);
  const [importParseError, setImportParseError] = useState('');

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportParseError('');
    try {
      const text = await file.text();
      const raw: unknown = JSON.parse(text);
      const parsed = parseLibraryImport(raw);
      if (!parsed) {
        setImportCandidate(null);
        setImportParseError('This file is not a valid Afterframe library backup.');
        return;
      }
      const counts = countLibraryEntries(parsed);
      if (counts.total === 0) {
        setImportCandidate(null);
        setImportParseError('This backup file does not contain any library entries.');
        return;
      }
      setImportCandidate({ filename: file.name, library: parsed, counts });
    } catch {
      setImportCandidate(null);
      setImportParseError('Could not read that JSON file. Choose a valid Afterframe backup.');
    }
  }

  const dangerConfirm = confirmation === 'clear-library' || confirmation === 'delete';
  const dangerDisabled = pending || securityPassword.length < 8;

  return (
    <div className="af-account-panel" role="tabpanel" aria-label="Account data and backup">
      <section className="af-account-card">
        <div className="af-account-section-head">
          <h4>Backup &amp; restore</h4>
        </div>
        <p className="af-meta">
          Export a complete JSON snapshot of your saved titles, progress, ratings, folders, notes, rewatches, and preferences — or merge a previous backup into @{account.username}.
        </p>
        <div className="af-actions">
          <button type="button" className="af-button af-secondary af-control-compact" disabled={pending} onClick={onExportJson}>
            Export library (.json)
          </button>
          <button
            type="button"
            className="af-button af-secondary af-control-compact"
            disabled={pending || controls.libraryBusy}
            onClick={() => fileInputRef.current?.click()}
          >
            Import backup (.json)
          </button>
          <input
            ref={fileInputRef}
            className="af-account-file-input"
            type="file"
            accept="application/json,.json"
            aria-label="Choose Afterframe JSON backup file"
            onChange={event => void handleFileChange(event)}
          />
        </div>
        {importParseError && <p className="af-account-field-error" role="alert">{importParseError}</p>}
        {importCandidate && (
          <div className="af-account-import-preview">
            <p className="af-meta">
              <strong>{importCandidate.filename}</strong>: {buildMigrationSummaryParts(importCandidate.counts).join(', ')}. Newer entries will be merged without removing existing items.
            </p>
            <div className="af-actions">
              <button
                type="button"
                className="af-button af-primary af-control-compact"
                disabled={pending}
                onClick={() => {
                  void onImportJson(importCandidate.library).then(ok => {
                    if (ok) setImportCandidate(null);
                  });
                }}
              >
                Merge {importCandidate.counts.total} {importCandidate.counts.total === 1 ? 'entry' : 'entries'}
              </button>
              <button
                type="button"
                className="af-button af-secondary af-control-compact"
                disabled={pending}
                onClick={() => setImportCandidate(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="af-account-card is-danger">
        <div className="af-account-section-head">
          <h4>Danger zone</h4>
        </div>
        <p className="af-meta">
          Clearing your library removes synced titles and history while keeping your account. Deleting your account permanently erases everything.
        </p>
        <div className="af-actions">
          <button
            type="button"
            className="af-button af-secondary af-control-compact"
            disabled={pending}
            aria-expanded={confirmation === 'clear-library'}
            onClick={event => onRequestConfirmation('clear-library', event.currentTarget)}
          >
            Clear synced library
          </button>
          <button
            type="button"
            className="af-button af-danger af-control-compact"
            disabled={pending}
            aria-expanded={confirmation === 'delete'}
            onClick={event => onRequestConfirmation('delete', event.currentTarget)}
          >
            Delete account
          </button>
        </div>

        {dangerConfirm && confirmation && (
          <div className="af-account-confirm">
            <h4 ref={confirmationHeading} tabIndex={-1}>{securityActions[confirmation].label}?</h4>
            <p className="af-meta">{securityActions[confirmation].description}</p>
            {confirmation === 'clear-library' && (
              <label className="af-account-check">
                <input
                  type="checkbox"
                  checked={keepPrefsOnClear}
                  disabled={pending}
                  onChange={event => onKeepPrefsChange(event.target.checked)}
                />
                <span>Keep my playback &amp; interface preferences</span>
              </label>
            )}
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
            <div className="af-actions">
              <button
                type="button"
                className={`af-button ${confirmation === 'delete' ? 'af-danger' : 'af-primary'} af-control-compact`}
                disabled={dangerDisabled}
                onClick={() => onConfirmAction(confirmation)}
              >
                {securityActions[confirmation].label}
              </button>
              <button type="button" className="af-button af-secondary af-control-compact" disabled={pending} onClick={onDismissConfirmation}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function AccountSignedInView({
  account,
  controls,
  tab,
  onTabChange,
  sessions,
  sessionsLoading,
  pending,
  availableGuest,
  confirmation,
  securityPassword,
  newSecurityPassword,
  confirmNewPassword,
  keepPrefsOnClear,
  recoveryCode,
  recoveryExpiresAt,
  confirmationHeading,
  onSignOut,
  onStartMigration,
  onSaveProfile,
  onRenameUsername,
  onRequestConfirmation,
  onSecurityPasswordChange,
  onNewSecurityPasswordChange,
  onConfirmNewPasswordChange,
  onKeepPrefsChange,
  onConfirmAction,
  onDismissConfirmation,
  onRevokeSession,
  onExportJson,
  onImportJson,
}: Readonly<{
  account: Account;
  controls: LibraryControls;
  tab: ProfileTabKey;
  onTabChange: (next: ProfileTabKey) => void;
  sessions: ActiveSession[];
  sessionsLoading: boolean;
  pending: boolean;
  availableGuest: LibraryCounts | null;
  confirmation: SecurityAction | undefined;
  securityPassword: string;
  newSecurityPassword: string;
  confirmNewPassword: string;
  keepPrefsOnClear: boolean;
  recoveryCode: string;
  recoveryExpiresAt: number | null;
  confirmationHeading: RefObject<HTMLHeadingElement | null>;
  onSignOut: () => void;
  onStartMigration: (guest: LibraryCounts) => void;
  onSaveProfile: (displayName: string, avatarColor: AvatarColor) => Promise<void>;
  onRenameUsername: (nextUsername: string, password: string) => Promise<boolean>;
  onRequestConfirmation: (action: SecurityAction, source: HTMLButtonElement) => void;
  onSecurityPasswordChange: (value: string) => void;
  onNewSecurityPasswordChange: (value: string) => void;
  onConfirmNewPasswordChange: (value: string) => void;
  onKeepPrefsChange: (checked: boolean) => void;
  onConfirmAction: (action: SecurityAction) => void;
  onDismissConfirmation: () => void;
  onRevokeSession: (sessionId: string) => void;
  onExportJson: () => void;
  onImportJson: (payload: Partial<Library>) => Promise<boolean>;
}>) {
  const label = accountDisplayName(account);
  const avatarColor = account.avatarColor || 'ember';
  const memberSince = formatMonthYear(account.createdAt);
  const sessionLabel = `${account.sessionCount ?? (sessions.length || 1)} ${(account.sessionCount ?? (sessions.length || 1)) === 1 ? 'session' : 'sessions'}`;

  return (
    <>
      <div className="af-account-hero">
        <div className="af-account-profile">
          <span className="af-account-avatar" data-avatar-color={avatarColor} aria-hidden="true">
            {accountInitial(account)}
          </span>
          <div className="af-account-profile-meta">
            <h3>{label}</h3>
            {account.displayName && <span className="af-account-handle">@{account.username}</span>}
            <Dialog.Description className="af-account-submeta">
              {memberSince ? `Member since ${memberSince} · ${sessionLabel}` : `Signed in · ${sessionLabel}`}
            </Dialog.Description>
          </div>
        </div>
        <button
          type="button"
          className="af-button af-secondary af-control-compact"
          disabled={pending || controls.libraryBusy}
          onClick={onSignOut}
        >
          Sign out
        </button>
      </div>

      {controls.libraryBusy && <output className="af-meta">Saving your library changes…</output>}

      {availableGuest && availableGuest.total > 0 && (
        <div className="af-account-guest-callout">
          <p>
            <strong>{availableGuest.total}</strong> local guest {availableGuest.total === 1 ? 'item' : 'items'} found on this browser.
          </p>
          <button
            type="button"
            className="af-button af-secondary af-control-compact"
            disabled={pending}
            onClick={() => onStartMigration(availableGuest)}
          >
            Review &amp; merge
          </button>
        </div>
      )}

      <div className="af-account-tabs" role="tablist" aria-label="Account sections">
        {([['profile', 'Profile'], ['security', 'Security'], ['data', 'Data']] as const).map(([key, text]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => onTabChange(key)}
          >
            {text}
          </button>
        ))}
      </div>

      {tab === 'profile' && (
        <ProfileTab
          account={account}
          controls={controls}
          pending={pending}
          onSaveProfile={onSaveProfile}
          onRenameUsername={onRenameUsername}
        />
      )}

      {tab === 'security' && (
        <SecurityTab
          account={account}
          sessions={sessions}
          sessionsLoading={sessionsLoading}
          pending={pending}
          confirmation={confirmation}
          securityPassword={securityPassword}
          newSecurityPassword={newSecurityPassword}
          confirmNewPassword={confirmNewPassword}
          recoveryCode={recoveryCode}
          recoveryExpiresAt={recoveryExpiresAt}
          confirmationHeading={confirmationHeading}
          onRequestConfirmation={onRequestConfirmation}
          onSecurityPasswordChange={onSecurityPasswordChange}
          onNewSecurityPasswordChange={onNewSecurityPasswordChange}
          onConfirmNewPasswordChange={onConfirmNewPasswordChange}
          onConfirmAction={onConfirmAction}
          onDismissConfirmation={onDismissConfirmation}
          onRevokeSession={onRevokeSession}
        />
      )}

      {tab === 'data' && (
        <DataTab
          account={account}
          controls={controls}
          pending={pending}
          confirmation={confirmation}
          securityPassword={securityPassword}
          keepPrefsOnClear={keepPrefsOnClear}
          confirmationHeading={confirmationHeading}
          onRequestConfirmation={onRequestConfirmation}
          onSecurityPasswordChange={onSecurityPasswordChange}
          onKeepPrefsChange={onKeepPrefsChange}
          onConfirmAction={onConfirmAction}
          onDismissConfirmation={onDismissConfirmation}
          onExportJson={onExportJson}
          onImportJson={onImportJson}
        />
      )}
    </>
  );
}

export function AccountProvider({ controls, children }: Readonly<{ controls: LibraryControls; children: ReactNode }>) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('signin');
  const [tab, setTab] = useState<ProfileTabKey>('profile');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [confirmation, setConfirmation] = useState<SecurityAction>();
  const [securityPassword, setSecurityPassword] = useState('');
  const [newSecurityPassword, setNewSecurityPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [keepPrefsOnClear, setKeepPrefsOnClear] = useState(true);
  const [turnstileSiteKey, setTurnstileSiteKey] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);
  const [pending, setPending] = useState<Action>();
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [recoveryExpiresAt, setRecoveryExpiresAt] = useState<number | null>(null);
  const [signupOnboarding, setSignupOnboarding] = useState<{ username: string; code: string; expiresAt: number | null } | null>(null);
  const [migration, setMigration] = useState<LibraryCounts | null>(null);
  const [clearGuestAfterMerge, setClearGuestAfterMerge] = useState(true);
  const [sessions, setSessions] = useState<ActiveSession[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);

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

  const loadSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const data = await request<{ sessions: ActiveSession[] }>('/api/account/sessions');
      if (Array.isArray(data?.sessions)) setSessions(data.sessions);
    } catch { /* Handled softly */ } finally {
      setSessionsLoading(false);
    }
  }, []);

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
    setRecoveryExpiresAt(null);
    setConfirmation(undefined);
    setSessions([]);
  }, [account?.id]);

  useEffect(() => {
    if (open && account && tab === 'security') {
      void loadSessions();
    }
  }, [open, account, tab, loadSessions]);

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
    setTab('profile');
    setUsername('');
    setPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    setConfirmation(undefined);
    setError('');
    setStatus('');
    setRecoveryCode('');
    setRecoveryExpiresAt(null);
    setSignupOnboarding(null);
    setOpen(true);
    if (controlsStateRef.current === 'unavailable') void controlsRefreshRef.current();
  }, []);

  function close() {
    setOpen(false);
    setRecoveryCode('');
    setRecoveryExpiresAt(null);
    setSignupOnboarding(null);
    setMigration(null);
    setPassword('');
    setConfirmPassword('');
    setSecurityPassword('');
    setNewSecurityPassword('');
    setConfirmNewPassword('');
    setConfirmation(undefined);
  }

  function switchMode(next: Mode) {
    setMode(next);
    setPassword('');
    setConfirmPassword('');
    setShowPassword(false);
    setTurnstileToken('');
    setTurnstileResetKey(k => k + 1);
    setError('');
    setStatus('');
  }

  async function runAction(action: Action, operation: () => Promise<void>): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    setPending(action);
    setError('');
    setStatus('');
    try {
      await operation();
      return true;
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : 'Afterframe could not complete that action. Try again.');
      return false;
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  }

  function finishPostAuth() {
    const summary = guestSummary();
    if (summary.total > 0) {
      setMigration(summary);
      setClearGuestAfterMerge(true);
    } else {
      close();
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controls.libraryBusy) return;
    const rawFields = Object.fromEntries(new FormData(event.currentTarget));
    const fields = {
      username: typeof rawFields.username === 'string' ? rawFields.username.trim() : '',
      password: typeof rawFields.password === 'string' ? rawFields.password : '',
      ...(typeof rawFields.code === 'string' ? { code: rawFields.code.trim() } : {}),
    };
    if ((mode === 'create' || mode === 'reset') && password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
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
      const payload = mode === 'create'
        ? {
            ...fields,
            includeRecoveryCode: true,
            ...(turnstileToken ? { 'cf-turnstile-response': turnstileToken, turnstileToken } : {}),
          }
        : fields;
      try {
        const session = await post<SessionResponse>(`/api/account/${mode}`, payload);
        controls.updateAccount(session.account, session.library);
        notify({ message: `Signed in as ${accountDisplayName(session.account)}.`, tone: 'success' });
        if (mode === 'create' && session.recoveryCode) {
          setSignupOnboarding({
            username: session.account.username,
            code: session.recoveryCode,
            expiresAt: session.recoveryExpiresAt ?? null,
          });
          return;
        }
        finishPostAuth();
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
      const skippedNote = result.skipped > 0 ? ` (${result.skipped} skipped)` : '';
      const message = result.totalImported > 0
        ? `Merged ${result.totalImported} browser ${itemWord} into your account${skippedNote}.`
        : result.skipped > 0
          ? `Could not merge ${result.skipped} browser ${result.skipped === 1 ? 'item' : 'items'}. Local guest data was kept.`
          : 'Your account already has the latest version of those items.';
      notify({ message, tone: result.skipped > 0 ? 'error' : 'success' });
      close();
    });
  }

  function signOut() {
    if (controls.libraryBusy) return;
    const previousId = account?.id;
    void runAction('signout', async () => {
      await post('/api/account/signout', {});
      clearAccountLocalData(previousId);
      controls.updateAccount(null, null);
      notify('Signed out.');
      close();
    });
  }

  function dismissConfirmation() {
    restoreSecurityFocus.current = true;
    setSecurityPassword('');
    setNewSecurityPassword('');
    setConfirmNewPassword('');
    setConfirmation(undefined);
  }

  async function saveProfile(displayName: string, avatarColor: AvatarColor) {
    await runAction('profile', async () => {
      const res = await post<{ ok: boolean; account: Account }>('/api/account/profile', { displayName, avatarColor });
      if (controls.updateAccountProfile) controls.updateAccountProfile(res.account);
      else controls.updateAccount(res.account, controls.library);
      setStatus('Profile updated.');
      notify({ message: 'Profile saved.', tone: 'success' });
    });
  }

  async function renameUsername(nextUsername: string, currentPassword: string): Promise<boolean> {
    return runAction('profile', async () => {
      const res = await post<{ ok: boolean; account: Account }>('/api/account/profile', {
        username: nextUsername,
        password: currentPassword,
      });
      if (controls.updateAccountProfile) controls.updateAccountProfile(res.account);
      else controls.updateAccount(res.account, controls.library);
      setStatus(`Username updated to @${res.account.username}.`);
      notify({ message: `Username changed to @${res.account.username}.`, tone: 'success' });
    });
  }

  function revokeSession(sessionId: string) {
    void runAction('revoke-session', async () => {
      await post('/api/account/revoke-session', { sessionId });
      setSessions(current => current.filter(s => s.id !== sessionId));
      setStatus('Session revoked.');
      void controls.refresh();
    });
  }

  function exportLibraryJson() {
    if (!account) return;
    const bundle = buildLibraryExport(controls.library);
    const counts = countLibraryEntries(bundle.library);
    const dateStamp = new Date().toISOString().slice(0, 10);
    triggerDownload(
      `afterframe-library-${account.username}-${dateStamp}.json`,
      JSON.stringify(bundle, null, 2),
      'application/json;charset=utf-8',
    );
    notify({ message: `Exported ${counts.total} library ${counts.total === 1 ? 'entry' : 'entries'}.`, tone: 'success' });
  }

  async function importLibraryJson(incoming: Partial<Library>): Promise<boolean> {
    return runAction('import-file', async () => {
      const result = await controls.importLibrary(incoming, { expectedAccountId: account?.id ?? null });
      const skippedNote = result.skipped > 0 ? ` (${result.skipped} skipped)` : '';
      const msg = result.totalImported > 0
        ? `Imported ${result.totalImported} ${result.totalImported === 1 ? 'entry' : 'entries'} from backup${skippedNote}.`
        : result.skipped > 0
          ? `Skipped ${result.skipped} ${result.skipped === 1 ? 'entry' : 'entries'} (older than existing or storage limit reached).`
          : 'Your account already has the latest version of those entries.';
      setStatus(msg);
      notify({ message: msg, tone: result.skipped > 0 && result.totalImported === 0 ? 'error' : 'success' });
    });
  }

  function performSecurityAction(action: SecurityAction) {
    const needsPwd = action === 'recovery-code' || action === 'change-password' || action === 'clear-library' || action === 'delete';
    if (needsPwd && securityPassword.length < 8) {
      setError('Enter your current password to continue.');
      return;
    }
    if (action === 'change-password') {
      if (newSecurityPassword.length < 8) {
        setError('Enter a new password of at least 8 characters.');
        return;
      }
      if (newSecurityPassword !== confirmNewPassword) {
        setError('New passwords do not match.');
        return;
      }
    }
    const previousId = account?.id;
    void runAction(action, async () => {
      let payload: Record<string, unknown> = {};
      if (action === 'recovery-code' || action === 'delete') payload = { password: securityPassword };
      else if (action === 'clear-library') payload = { password: securityPassword, keepPreferences: keepPrefsOnClear };
      else if (action === 'change-password') payload = { currentPassword: securityPassword, newPassword: newSecurityPassword };
      const result = await post<{ code?: string; expiresAt?: number; account?: Account; library?: Partial<Library> }>(`/api/account/${action}`, payload);
      if (action === 'delete') {
        clearAccountLocalData(previousId);
        controls.updateAccount(null, null);
        notify('Account deleted.');
        dismissConfirmation();
        close();
        return;
      }
      if (action === 'clear-library') {
        if (previousId !== undefined) {
          clearOfflineReading(previousId);
          clearPendingPlayback(previousId);
        }
        if (result.account && result.library) {
          controls.updateAccount(result.account, result.library);
        } else {
          void controls.refresh();
        }
        notify({ message: 'Synced library cleared.', tone: 'success' });
        setStatus('Synced library cleared.');
        dismissConfirmation();
        return;
      }
      if (action === 'recovery-code' && result.code) {
        setRecoveryCode(result.code);
        setRecoveryExpiresAt(result.expiresAt ?? null);
        void controls.refresh();
      }
      if (action === 'revoke-recovery-code') {
        setRecoveryCode('');
        setRecoveryExpiresAt(null);
        void controls.refresh();
      }
      if (action === 'revoke-other' || action === 'change-password') {
        void loadSessions();
        void controls.refresh();
      }
      const messages: Record<Exclude<SecurityAction, 'delete' | 'clear-library'>, string> = {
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
  const availableGuest = account && !migration && !signupOnboarding ? guestSummary() : null;
  const isBusy = Boolean(pending);

  let dialogTitle = modes[mode].title;
  if (verifying) dialogTitle = 'Account';
  else if (signupOnboarding) dialogTitle = 'Save recovery code';
  else if (account) dialogTitle = 'Account';

  let dialogBody: ReactNode;
  if (verifying) {
    dialogBody = <output className="af-meta">Checking your session…</output>;
  } else if (account && signupOnboarding) {
    dialogBody = (
      <AccountOnboardingView
        username={signupOnboarding.username}
        code={signupOnboarding.code}
        expiresAt={signupOnboarding.expiresAt}
        onContinue={() => {
          setSignupOnboarding(null);
          finishPostAuth();
        }}
      />
    );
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
        tab={tab}
        onTabChange={next => {
          setTab(next);
          setConfirmation(undefined);
          setError('');
          setStatus('');
        }}
        sessions={sessions}
        sessionsLoading={sessionsLoading}
        pending={isBusy}
        availableGuest={availableGuest}
        confirmation={confirmation}
        securityPassword={securityPassword}
        newSecurityPassword={newSecurityPassword}
        confirmNewPassword={confirmNewPassword}
        keepPrefsOnClear={keepPrefsOnClear}
        recoveryCode={recoveryCode}
        recoveryExpiresAt={recoveryExpiresAt}
        confirmationHeading={confirmationHeading}
        onSignOut={signOut}
        onStartMigration={guest => { setMigration(guest); setClearGuestAfterMerge(true); }}
        onSaveProfile={saveProfile}
        onRenameUsername={renameUsername}
        onRequestConfirmation={(action, source) => {
          securityInvoker.current = source;
          setStatus('');
          setError('');
          setSecurityPassword('');
          setNewSecurityPassword('');
          setConfirmNewPassword('');
          setConfirmation(action);
        }}
        onSecurityPasswordChange={setSecurityPassword}
        onNewSecurityPasswordChange={setNewSecurityPassword}
        onConfirmNewPasswordChange={setConfirmNewPassword}
        onKeepPrefsChange={setKeepPrefsOnClear}
        onConfirmAction={performSecurityAction}
        onDismissConfirmation={dismissConfirmation}
        onRevokeSession={revokeSession}
        onExportJson={exportLibraryJson}
        onImportJson={importLibraryJson}
      />
    );
  } else {
    dialogBody = (
      <AccountAuthForm
        mode={mode}
        username={username}
        password={password}
        confirmPassword={confirmPassword}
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
        onPasswordChange={setPassword}
        onConfirmPasswordChange={setConfirmPassword}
        onTogglePassword={() => setShowPassword(value => !value)}
        onSwitchMode={switchMode}
        onSubmit={submit}
      />
    );
  }

  return <openAccountContext.Provider value={openAccount}>
    {children}
    <Dialog.Root open={open} onOpenChange={next => { if (!next && !inFlight.current && !(account && signupOnboarding)) close(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="af-scrim" />
        <Dialog.Popup className="af-modal af-modal-structured af-account-modal"
          initialFocus={() => usernameInput.current ?? closeButton.current}
          finalFocus={() => invoker.current?.isConnected ? invoker.current : document.getElementById('main')}>
          <header className="af-account-heading">
            <Dialog.Title>{dialogTitle}</Dialog.Title>
            <Dialog.Close ref={closeButton} className="af-icon-button" aria-label="Close account dialog"
              disabled={Boolean(account && signupOnboarding)}
              aria-disabled={isBusy || Boolean(account && signupOnboarding)}><Icon name="close" /></Dialog.Close>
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
