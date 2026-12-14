import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountButton, AccountProvider } from '../Account';
import { clearAccountLocalData, countLibraryEntries, type Account, type Library, type LibraryControls } from '../library';
import { ToastProvider } from '../Toast';

function emptyLibrary(): Library {
  return {
    saved: {},
    watched: {},
    ratings: {},
    progress: {},
    preferences: {},
    reading: {},
    history: {},
    notifications: {},
    folders: {},
    notes: {},
    rewatches: {},
    smartFolders: {},
  };
}

function makeControls(account: Account | null, library: Library = emptyLibrary(), overrides: Partial<LibraryControls> = {}): LibraryControls {
  return {
    account,
    library,
    ready: true,
    state: account ? 'account' : 'guest',
    isPending: () => false,
    completing: [],
    problems: {},
    error: '',
    refresh: vi.fn(async () => {}),
    toggleSaved: vi.fn(async () => true),
    toggleWatched: vi.fn(async () => {}),
    markEpisodesWatched: vi.fn(async () => true),
    rate: vi.fn(async () => true),
    rateEpisode: vi.fn(async () => true),
    setStatus: vi.fn(async () => true),
    setComicStatus: vi.fn(async () => true),
    setPreference: vi.fn(async () => true),
    recordReading: vi.fn(async () => true),
    removeReading: vi.fn(async () => true),
    recordProgress: vi.fn(),
    recordHistory: vi.fn(),
    removeHistory: vi.fn(),
    clearHistory: vi.fn(async () => true),
    markNotification: vi.fn(async () => true),
    markAllNotificationsRead: vi.fn(async () => true),
    dismissNotification: vi.fn(async () => true),
    clearReadNotifications: vi.fn(async () => true),
    createFolder: vi.fn(async () => undefined),
    renameFolder: vi.fn(),
    deleteFolder: vi.fn(),
    toggleFolderItem: vi.fn(),
    toggleFolderRanked: vi.fn(async () => true),
    reorderFolderItems: vi.fn(async () => true),
    saveNote: vi.fn(async () => true),
    startRewatch: vi.fn(async () => true),
    toggleRewatchEpisode: vi.fn(async () => true),
    finishRewatch: vi.fn(async () => true),
    saveSmartFolder: vi.fn(async () => true),
    importLibrary: vi.fn(async () => ({ totalImported: 2, skipped: 0 })),
    updateAccount: vi.fn(),
    updateAccountProfile: vi.fn(),
    libraryBusy: false,
    recoverable: [],
    hasDeferredForOtherAccount: false,
    recover: vi.fn(async () => {}),
    removeDeferred: vi.fn(),
    replaying: false,
    recoveryStatus: '',
    recoveryError: '',
    undoable: undefined,
    undo: vi.fn(async () => {}),
    mutationMessage: '',
    ...overrides,
  };
}

describe('Account UI & library account helpers', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('counts Phase 3 library buckets (notes, rewatches, smartFolders, preferences) and cleans local keys on sign-out', () => {
    const counts = countLibraryEntries({
      saved: {},
      notes: { 'movie-1': { key: 'movie-1', title: 'Test', text: 'Great', updated: 1 } },
      rewatches: { 'tv-2': { itemKey: 'tv-2', title: 'Show', count: 1, history: [], updated: 1 } },
      smartFolders: { sf1: { id: 'sf1', name: 'Top', color: 'gold', rules: { mode: 'video' }, created: 1, updated: 1 } },
      preferences: { intro: false },
    });
    expect(counts.notes).toBe(1);
    expect(counts.rewatches).toBe(1);
    expect(counts.smartFolders).toBe(1);
    expect(counts.preferences).toBe(1);
    expect(counts.total).toBe(4);

    localStorage.setItem('afterframe.pendingPlayback.7', '{}');
    localStorage.setItem('afterframe.captionStyle', '{"size":"large"}');
    localStorage.setItem('afterframe.spoilers.tv-10', 'false');
    localStorage.setItem('afterframe.library.viewMode', 'list');
    clearAccountLocalData(7);
    expect(localStorage.getItem('afterframe.pendingPlayback.7')).toBeNull();
    expect(localStorage.getItem('afterframe.captionStyle')).toBeNull();
    expect(localStorage.getItem('afterframe.spoilers.tv-10')).toBeNull();
    expect(localStorage.getItem('afterframe.library.viewMode')).toBeNull();
  });

  it('enforces password confirmation on signup and displays the generated recovery code onboarding step', async () => {
    const generatedCode = 'a'.repeat(48);
    const createdAccount: Account = {
      id: 10,
      username: 'newuser',
      displayName: null,
      avatarColor: 'ember',
      createdAt: Date.now(),
      recoveryCode: { active: true, expiresAt: Date.now() + 86400_000 },
      sessionCount: 1,
      storage: { rows: 0, maxRows: 25_000, bytes: 0, maxBytes: 10 * 1024 * 1024 },
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/api/status') return Response.json({});
      if (url === '/api/account/create') {
        const body = JSON.parse(String(init?.body || '{}'));
        expect(body.includeRecoveryCode).toBe(true);
        return Response.json({
          account: createdAccount,
          library: emptyLibrary(),
          recoveryCode: generatedCode,
          recoveryExpiresAt: createdAccount.recoveryCode?.expiresAt,
        });
      }
      return Response.json({});
    });

    let currentAccount: Account | null = null;
    const controls = makeControls(currentAccount);
    const { rerender } = render(
      <ToastProvider>
        <AccountProvider controls={controls}>
          <AccountButton className="af-account">Sign in</AccountButton>
        </AccountProvider>
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'newuser' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'SuperSecret123!' } });
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'Mismatch123!' } });

    expect(screen.getByText('Passwords do not match.')).toBeTruthy();
    const submitBtn = screen.getAllByRole('button', { name: 'Create account' }).find(b => b.getAttribute('type') === 'submit')!;
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'SuperSecret123!' } });
    expect((submitBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/account/create', expect.anything()));

    currentAccount = createdAccount;
    rerender(
      <ToastProvider>
        <AccountProvider controls={makeControls(currentAccount)}>
          <AccountButton className="af-account">newuser</AccountButton>
        </AccountProvider>
      </ToastProvider>,
    );

    await waitFor(() => expect(screen.getByText('Save recovery code')).toBeTruthy());
    expect(screen.getByLabelText('Recovery code').textContent).toBe(generatedCode);
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download .txt' })).toBeTruthy();
  });

  it('renders Profile, Security (sessions list), and Data (backup) tabs for signed-in accounts', async () => {
    const account: Account = {
      id: 4,
      username: 'augus',
      displayName: 'Augustas',
      avatarColor: 'steel',
      createdAt: Date.parse('2026-01-15T00:00:00Z'),
      recoveryCode: { active: true, expiresAt: Date.parse('2027-06-01T00:00:00Z') },
      sessionCount: 2,
      storage: { rows: 120, maxRows: 25_000, bytes: 49_152, maxBytes: 10 * 1024 * 1024 },
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/account/sessions') {
        return Response.json({
          sessions: [
            { id: 'aaaa1111bbbb2222', device: 'Chrome on Windows', createdAt: Date.now() - 3600_000, lastSeen: Date.now(), expires: Date.now() + 86400_000, current: true },
            { id: 'cccc3333dddd4444', device: 'Safari on iOS', createdAt: Date.now() - 7200_000, lastSeen: Date.now() - 1800_000, expires: Date.now() + 86400_000, current: false },
          ],
        });
      }
      if (url === '/api/account/revoke-session') {
        return Response.json({ ok: true, revoked: true });
      }
      return Response.json({});
    });

    const controls = makeControls(account);
    render(
      <ToastProvider>
        <AccountProvider controls={controls}>
          <AccountButton className="af-account">Augustas</AccountButton>
        </AccountProvider>
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Augustas' }));
    expect(screen.getByText('@augus')).toBeTruthy();
    expect(screen.getByText(/120 \/ 25,000 records/)).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Security' }));
    await waitFor(() => expect(screen.getByText('Chrome on Windows')).toBeTruthy());
    expect(screen.getByText('Safari on iOS')).toBeTruthy();
    expect(screen.getByText('This device')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/account/revoke-session', expect.anything()));
    await waitFor(() => expect(screen.queryByText('Safari on iOS')).toBeNull());

    fireEvent.click(screen.getByRole('tab', { name: 'Data' }));
    expect(screen.getByRole('button', { name: 'Export library (.json)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import backup (.json)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear synced library' })).toBeTruthy();
  });
});
