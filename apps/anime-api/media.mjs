import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { publicUrl, readPublic, expectOk } from './http.mjs';
import { ScraperError } from './errors.mjs';

export class MediaRelay {
  constructor({ secret = randomBytes(32).toString('hex'), read = readPublic, now = Date.now } = {}) {
    if (Buffer.byteLength(secret) < 32) throw new Error('ANIME_MEDIA_SECRET must contain at least 32 bytes.');
    this.secret = secret;
    this.read = read;
    this.now = now;
  }
  sign(url, referer, expires = this.now() + 8 * 3600000) {
    const data = Buffer.from(
      JSON.stringify({ url: publicUrl(url).href, referer: publicUrl(referer).href, expires }),
    ).toString('base64url');
    const signature = createHmac('sha256', this.secret).update(data).digest('base64url');
    return `/v1/media/${data}.${signature}`;
  }
  verify(token) {
    if (typeof token !== 'string' || token.length > 12000 || !/^[\w-]+\.[\w-]+$/.test(token))
      throw new ScraperError('INVALID_GRANT', 'Invalid media grant.', 403);
    const [data, signature] = token.split('.');
    const expected = createHmac('sha256', this.secret).update(data).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new ScraperError('INVALID_GRANT', 'Invalid media grant.', 403);
    let grant;
    try {
      grant = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    } catch {
      throw new ScraperError('INVALID_GRANT', 'Invalid media grant.', 403);
    }
    if (!Number.isFinite(grant.expires) || grant.expires <= this.now())
      throw new ScraperError('EXPIRED_GRANT', 'Media link expired. Reload the episode.', 410);
    publicUrl(grant.url);
    publicUrl(grant.referer);
    return grant;
  }
  publish(stream) {
    return {
      ...stream,
      referer: undefined,
      hls: this.sign(stream.hls, stream.referer),
      subtitles: stream.subtitles.map((entry) => ({ ...entry, url: this.sign(entry.url, stream.referer) })),
    };
  }
  rewrite(manifest, base, grant) {
    if (!manifest.trimStart().startsWith('#EXTM3U'))
      throw new ScraperError('INVALID_PLAYLIST', 'Source returned an invalid HLS playlist.');
    const lines = manifest.split(/\r?\n/);
    if (lines.length > 5000) {
      throw new ScraperError('INVALID_PLAYLIST', 'HLS playlist exceeds maximum line count.');
    }
    const hosts = new Set();
    const signed = (raw) => {
      if (raw.includes('{$')) throw new ScraperError('UNSUPPORTED_PLAYLIST', 'Variable HLS URLs are not supported.');
      const resolved = publicUrl(new URL(raw, base).href);
      const cleanHost = resolved.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (isIP(cleanHost) || cleanHost === 'localhost' || cleanHost.endsWith('.local') || cleanHost.endsWith('.internal')) {
        throw new ScraperError('UNSAFE_URL', 'Playlist references a disallowed host.');
      }
      hosts.add(cleanHost);
      if (hosts.size > 8) {
        throw new ScraperError('UNSAFE_URL', 'Playlist references too many distinct hosts.');
      }
      return this.sign(resolved.href, grant.referer, grant.expires);
    };
    return lines
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (!trimmed.startsWith('#')) return signed(trimmed);
        return line.replace(
          /\bURI\s*=\s*(?:"([^"]*)"|([^,\r\n]*))/g,
          (_match, quoted, bare) => `URI="${signed(quoted ?? bare.trim())}"`,
        );
      })
      .join('\n');
  }
  async get(token, range) {
    const grant = this.verify(token);
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range))
      throw new ScraperError('INVALID_RANGE', 'Invalid byte range.', 416);
    // Playlists must always be fetched whole so every URI can be rewritten.
    const isPlaylist = /\.m3u8(?:[?#]|$)/i.test(grant.url);
    const upstream = await this.read(grant.url, {
      maxBytes: isPlaylist ? 2 * 1024 * 1024 : 16 * 1024 * 1024,
      headers: { referer: grant.referer, ...(range && !isPlaylist ? { range } : {}) },
    });
    if (upstream.status === 416)
      return { status: 416, headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(0) };
    expectOk(upstream);
    const mime = String(upstream.headers['content-type'] || '')
      .split(';')[0]
      .toLowerCase();
    const playlist = isPlaylist || /mpegurl/.test(mime) || upstream.body.subarray(0, 7).toString() === '#EXTM3U';
    if (playlist)
      return {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        body: Buffer.from(this.rewrite(upstream.body.toString('utf8'), upstream.url, grant)),
      };
    if (
      ['text/html', 'application/xhtml+xml', 'application/javascript', 'text/javascript', 'image/svg+xml'].includes(
        mime,
      )
    )
      throw new ScraperError('INVALID_MEDIA', 'Source returned a page instead of media.');
    const headers = {
      'content-type': /\.vtt(?:[?#]|$)/i.test(grant.url) ? 'text/vtt; charset=utf-8' : 'application/octet-stream',
    };
    for (const name of ['content-range', 'accept-ranges'])
      if (upstream.headers[name]) headers[name] = upstream.headers[name];
    return { status: upstream.status, headers, body: upstream.body };
  }
}
