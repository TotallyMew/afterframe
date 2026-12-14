import { createHash, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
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
  contentType = '',
  now = new Date(),
}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const payloadHash = sha256Hex(payload);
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

async function s3Request(config, method, key, { query = {}, body = Buffer.alloc(0), contentType = '' } = {}) {
  const url = buildObjectUrl(config.endpoint, config.bucket, key);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers = signS3Request({
    method,
    url,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    body,
    contentType,
  });
  const response = await fetch(url, {
    method,
    headers,
    body: method === 'PUT' || method === 'POST' ? body : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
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
    await execFileAsync('pg_dump', [
      '--format=custom',
      '--compress=9',
      '--no-owner',
      '--no-privileges',
      '--file', dumpFile,
    ], { maxBuffer: 16 * 1024 * 1024, env: pgEnv });

    const info = await stat(dumpFile);
    if (!info.size) throw new Error('pg_dump produced an empty archive.');

    const { stdout: manifest } = await execFileAsync('pg_restore', ['--list', dumpFile], { maxBuffer: 16 * 1024 * 1024 });
    const verification = verifyRestoreManifest(manifest);
    if (!verification.ok) {
      throw new Error(`Backup verification failed: expected accounts and library tables (found ${verification.entryCount} entries).`);
    }

    const bytes = await readFile(dumpFile);
    const checksum = sha256Hex(bytes);
    const s3 = { endpoint, bucket, region, accessKeyId, secretAccessKey };
    await s3Request(s3, 'PUT', objectKey, { body: bytes, contentType: 'application/octet-stream' });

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
      bytes: bytes.length,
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
