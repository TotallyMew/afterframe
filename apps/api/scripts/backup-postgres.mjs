import { createHash, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalQuery(searchParams) {
  return [...searchParams.entries()]
    .sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');
}

/**
 * Sign an S3-compatible request using AWS Signature Version 4 (path-style URL).
 * @param {{
 *   method: string;
 *   url: URL;
 *   region: string;
 *   accessKeyId: string;
 *   secretAccessKey: string;
 *   body?: Buffer | string;
 *   checksum?: string;
 *   contentType?: string;
 *   now?: Date;
 * }} options
 */
export function signS3Request({
  method,
  url,
  region,
  accessKeyId,
  secretAccessKey,
  body = Buffer.alloc(0),
  checksum,
  contentType = '',
  now = new Date(),
}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const payloadHash = checksum ?? sha256Hex(payload);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  /** @type {Record<string, string>} */
  const headersToSign = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) headersToSign['content-type'] = contentType;

  const sortedHeaderKeys = Object.keys(headersToSign).sort();
  const canonicalHeaders = sortedHeaderKeys.map(k => `${k}:${headersToSign[k].trim()}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');
  const canonicalPath = url.pathname
    .split('/')
    .map(segment => encodeRfc3986(decodeURIComponent(segment)))
    .join('/');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath,
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    ...headersToSign,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function verifyRestoreManifest(listOutput) {
  const lines = String(listOutput || '').split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith(';'));
  const hasAccounts = lines.some(line => /\bTABLE DATA\b.*\baccounts\b/i.test(line) || /\bTABLE\b.*\baccounts\b/i.test(line));
  const hasLibrary = lines.some(line => /\bTABLE DATA\b.*\blibrary\b/i.test(line) || /\bTABLE\b.*\blibrary\b/i.test(line));
  return {
    ok: lines.length >= 3 && hasAccounts && hasLibrary,
    entryCount: lines.length,
    hasAccounts,
    hasLibrary,
  };
}

function buildObjectUrl(endpoint, bucket, key = '') {
  const base = new URL(endpoint);
  const cleanBase = base.href.replace(/\/+$/, '');
  const encodedKey = key ? `/${key.split('/').map(encodeURIComponent).join('/')}` : '';
  return new URL(`${cleanBase}/${encodeURIComponent(bucket)}${encodedKey}`);
}

async function s3Request(config, method, key, { query = {}, upload = null, contentType = '', verify = '' } = {}) {
  const url = buildObjectUrl(config.endpoint, config.bucket, key);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers = signS3Request({
    method,
    url,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    checksum: upload?.checksum,
    contentType,
  });
  const response = await fetch(url, {
    method,
    headers,
    ...(upload ? { body: createReadStream(upload.file), duplex: 'half',
      headers: { ...headers, 'content-length': String(upload.size) } } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  if (response.ok && verify) {
    const hash = createHash('sha256');
    for await (const chunk of response.body) hash.update(chunk);
    if (hash.digest('hex') !== verify) throw new Error('Stored backup checksum mismatch');
    return '';
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`S3 ${method} ${key || '/'} failed with HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  return text;
}

function extractKeysFromListXml(xml) {
  const keys = [];
  const pattern = /<Key>([^<]+)<\/Key>/g;
  let match;
  while ((match = pattern.exec(xml)) !== null) {
    keys.push(match[1]);
  }
  return keys;
}

export function pgEnvFromDatabaseUrl(databaseUrl, baseEnv = process.env) {
  const parsed = new URL(databaseUrl);
  const env = { ...baseEnv };
  if (parsed.hostname) env.PGHOST = parsed.hostname;
  if (parsed.port) env.PGPORT = parsed.port;
  if (parsed.username) env.PGUSER = decodeURIComponent(parsed.username);
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
  const dbName = parsed.pathname.replace(/^\/+/, '');
  if (dbName) env.PGDATABASE = decodeURIComponent(dbName);
  const sslMode = parsed.searchParams.get('sslmode');
  if (sslMode) env.PGSSLMODE = sslMode;
  return env;
}

export function redactConnectionStrings(message) {
  return String(message || '').replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, 'postgresql://[REDACTED]');
}

// A disposable cluster using only a private Unix socket. Never inherit
// production PG settings, credentials or connection defaults in this step.
export async function verifyLocalRestore(workDir, dumpFile) {
  const data = join(workDir, 'restore');
  const env = { PATH: process.env.PATH, LANG: 'C', PGHOST: workDir, PGUSER: 'postgres', PGDATABASE: 'postgres' };
  const run = (binary, args) => execFileAsync(binary, args, { env, timeout: 180000 });
  await run('initdb', ['-D', data, '--no-sync', '--auth-local=trust', '--auth-host=reject', '-E', 'UTF8', '-U', 'postgres']);
  await run('pg_ctl', ['-D', data, '-l', join(workDir, 'restore.log'), '-o',
    `-h '' -k ${workDir} -c shared_buffers=16MB -c max_connections=12 -c jit=off`, '-w', 'start']);
  try {
    await run('pg_restore', ['--exit-on-error', '--no-owner', '--no-privileges', '-d', 'postgres', dumpFile]);
    const { stdout } = await run('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', `
      WITH actual AS (
        SELECT account_id, count(*) AS total, sum(octet_length(value)) AS bytes
        FROM library WHERE kind <> 'notifications' GROUP BY account_id
      ) SELECT count(*) FROM actual a FULL JOIN library_usage u USING(account_id)
        WHERE coalesce(a.total,0) <> coalesce(u.total,0) OR coalesce(a.bytes,0) <> coalesce(u.bytes,0);
    `]);
    if (stdout.trim() !== '0') throw new Error('Restored library totals disagree');
    await run('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c',
      'SELECT 1 FROM accounts, provider_credentials, playback_versions, library_revisions LIMIT 0']);
  } finally {
    await run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
  }
}

export const BACKUP_EXCLUDED_DATA_TABLES = [
  'public.afterframe_metadata',
  'public.afterframe_imdb_dataset',
  'public.afterframe_snapshots',
];

export function buildPgDumpArgs(dumpFile) {
  return [
    '--format=custom',
    '--compress=9',
    '--no-owner',
    '--no-privileges',
    ...BACKUP_EXCLUDED_DATA_TABLES.map(table => `--exclude-table-data=${table}`),
    '--file', dumpFile,
  ];
}

async function runBackup() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const endpoint = (process.env.BUCKET_ENDPOINT || process.env.AWS_ENDPOINT_URL || '').trim();
  const bucket = (process.env.BUCKET_NAME || process.env.AWS_S3_BUCKET_NAME || '').trim();
  const region = (process.env.BUCKET_REGION || process.env.AWS_DEFAULT_REGION || 'auto').trim();
  const accessKeyId = (process.env.BUCKET_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.BUCKET_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  const retentionCount = Math.max(3, Math.min(90, Number(process.env.BACKUP_RETENTION_COUNT) || 14));
  const prefix = (process.env.BACKUP_PREFIX || 'postgres/').replace(/^\/+/, '');

  if (!databaseUrl) throw new Error('DATABASE_URL is required.');
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error('Bucket credentials (BUCKET_ENDPOINT, BUCKET_NAME, BUCKET_ACCESS_KEY_ID, BUCKET_SECRET_ACCESS_KEY) are required.');
  }

  const workDir = await mkdtemp(join(tmpdir(), 'afterframe-pg-backup-'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dumpFile = join(workDir, `afterframe-${stamp}.dump`);
  const objectKey = `${prefix}afterframe-${stamp}.dump`;

  try {
    const pgEnv = pgEnvFromDatabaseUrl(databaseUrl);
    await execFileAsync('pg_dump', buildPgDumpArgs(dumpFile), { maxBuffer: 16 * 1024 * 1024, env: pgEnv });

    const info = await stat(dumpFile);
    if (!info.size) throw new Error('pg_dump produced an empty archive.');

    const { stdout: manifest } = await execFileAsync('pg_restore', ['--list', dumpFile], { maxBuffer: 16 * 1024 * 1024 });
    const verification = verifyRestoreManifest(manifest);
    if (!verification.ok) {
      throw new Error(`Backup verification failed: expected accounts and library tables (found ${verification.entryCount} entries).`);
    }

    const hash = createHash('sha256');
    for await (const chunk of createReadStream(dumpFile)) hash.update(chunk);
    const checksum = hash.digest('hex');
    const s3 = { endpoint, bucket, region, accessKeyId, secretAccessKey };
    await s3Request(s3, 'PUT', objectKey, { upload: { file: dumpFile, checksum, size: info.size }, contentType: 'application/octet-stream' });
    await s3Request(s3, 'GET', objectKey, { verify: checksum });
    // Keep every previous restore point if validation fails.
    if (process.env.AFTERFRAME_VERIFY_RESTORE === '1') {
      try { await verifyLocalRestore(workDir, dumpFile); }
      catch { throw new Error('Uploaded archive failed isolated restore validation. No previous backups pruned.'); }
      await execFileAsync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', `
        INSERT INTO afterframe_jobs VALUES ('backup', (extract(epoch from now()) * 1000)::bigint)
        ON CONFLICT(name) DO UPDATE SET completed_at = excluded.completed_at
      `], { env: pgEnv, timeout: 15000 });
    }

    const listXml = await s3Request(s3, 'GET', '', { query: { 'list-type': '2', prefix } });
    const existingKeys = extractKeysFromListXml(listXml)
      .filter(k => k.startsWith(prefix) && k.endsWith('.dump'))
      .sort();
    let pruned = 0;
    if (existingKeys.length > retentionCount) {
      const toDelete = existingKeys.slice(0, existingKeys.length - retentionCount);
      for (const oldKey of toDelete) {
        await s3Request(s3, 'DELETE', oldKey);
        pruned++;
      }
    }

    console.log(JSON.stringify({
      ok: true,
      objectKey,
      bytes: info.size,
      checkedStoredBytes: true,
      restored: process.env.AFTERFRAME_VERIFY_RESTORE === '1',
      sha256: checksum,
      verifiedEntries: verification.entryCount,
      retainedBackups: Math.min(existingKeys.length, retentionCount),
      prunedBackups: pruned,
      timestamp: new Date().toISOString(),
    }));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

const isEntrypoint = process.argv[1] && new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href === import.meta.url;
if (isEntrypoint) {
  runBackup().catch(error => {
    console.error(JSON.stringify({ ok: false, error: redactConnectionStrings(error instanceof Error ? error.message : 'Backup failed.') }));
    process.exit(1);
  });
}
