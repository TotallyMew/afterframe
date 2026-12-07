export function migrateAccounts(db) {
  let version = db.prepare('PRAGMA user_version').get().user_version;
  if (version < 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`UPDATE library SET value = json_set(value, '$.score', json_extract(value, '$.score') * 2, '$.scale', 10)
          WHERE kind = 'ratings' AND json_extract(value, '$.scale') IS NULL;
        CREATE TABLE IF NOT EXISTS recovery_codes (
          account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
          code_hash TEXT NOT NULL,
          expires INTEGER
        );
        CREATE TABLE IF NOT EXISTS release_snapshots (series_id INTEGER PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS playback_versions (
          account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, key TEXT NOT NULL, updated INTEGER NOT NULL,
          PRIMARY KEY (account_id, kind, key)
        );
        PRAGMA user_version = 2;`);
      db.exec('COMMIT');
      version = 2;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  if (version < 2) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const cols = db.prepare('PRAGMA table_info(recovery_codes)').all();
      if (!cols.some(col => col.name === 'expires')) {
        db.exec('ALTER TABLE recovery_codes ADD COLUMN expires INTEGER;');
      }
      db.exec('PRAGMA user_version = 2;');
      db.exec('COMMIT');
      version = 2;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  if (version < 3) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const accountCols = new Set(db.prepare('PRAGMA table_info(accounts)').all().map(col => col.name));
      if (accountCols.size > 0) {
        if (!accountCols.has('created_at')) db.exec('ALTER TABLE accounts ADD COLUMN created_at INTEGER;');
        if (!accountCols.has('display_name')) db.exec('ALTER TABLE accounts ADD COLUMN display_name TEXT;');
        if (!accountCols.has('avatar_color')) db.exec('ALTER TABLE accounts ADD COLUMN avatar_color TEXT;');
      }

      const sessionCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(col => col.name));
      if (sessionCols.size > 0) {
        if (!sessionCols.has('id')) db.exec('ALTER TABLE sessions ADD COLUMN id TEXT;');
        if (!sessionCols.has('created_at')) db.exec('ALTER TABLE sessions ADD COLUMN created_at INTEGER;');
        if (!sessionCols.has('last_seen')) db.exec('ALTER TABLE sessions ADD COLUMN last_seen INTEGER;');
        if (!sessionCols.has('device')) db.exec('ALTER TABLE sessions ADD COLUMN device TEXT;');
        db.exec(`UPDATE sessions SET id = lower(hex(randomblob(16))) WHERE id IS NULL;`);
        db.exec('CREATE INDEX IF NOT EXISTS sessions_account_id ON sessions (account_id, id);');
      }

      db.exec('PRAGMA user_version = 3;');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
