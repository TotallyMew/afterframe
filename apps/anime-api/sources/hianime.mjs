import { selectAll, selectOne } from 'css-select';
import { textContent } from 'domutils';
import { parseDocument } from 'htmlparser2';
import { Cache } from '../cache.mjs';
import { publicUrl, readPublic, expectOk } from '../http.mjs';
import { ScraperError, requireValue } from '../errors.mjs';

const text = (value) =>
  String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
const slugPattern = /^[a-z0-9][a-z0-9-]{0,180}-[1-9]\d{0,9}$/;
const numberPattern = /^[1-9]\d{0,4}(?:\.\d{1,2})?$/;
const providerName = (value) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);

function firstText(root, selector) {
  const node = selectOne(selector, root);
  return node ? text(textContent(node)) : '';
}

export function parseSearch(html, origin) {
  const document = parseDocument(html);
  const results = new Map();
  for (const card of selectAll('.film_list-wrap .flw-item', document)) {
    const link = selectOne('.film-name a', card);
    if (!link?.attribs.href) continue;
    let url;
    try {
      url = new URL(link.attribs.href, origin);
    } catch {
      continue;
    }
    const id = url.pathname.replace(/^\/(?:watch\/)?/, '');
    const title = text(textContent(link));
    if (url.origin !== origin || !slugPattern.test(id) || !title) continue;
    const image = selectOne('img.film-poster-img', card)?.attribs;
    results.set(id, {
      id,
      title,
      japaneseTitle: text(link.attribs['data-jname']) || null,
      poster: image?.['data-src'] || image?.src || null,
      episodes: {
        sub: Number(firstText(card, '.tick-sub')) || 0,
        dub: Number(firstText(card, '.tick-dub')) || 0,
      },
      format: firstText(card, '.fdi-item') || null,
    });
  }
  if (!results.size && !selectOne('.film_list-wrap, .no-results, .alert', document))
    throw new ScraperError('SOURCE_CHANGED', 'Search markup changed or the source returned a challenge page.');
  return {
    results: [...results.values()],
    hasNextPage: Boolean(selectOne('.pagination .page-item a[rel="next"], .pagination .page-item .fa-angle-right', document)),
  };
}

export function parseDetails(html, id) {
  const document = parseDocument(html);
  const title = firstText(document, '.anisc-detail .film-name');
  if (!title) throw new ScraperError('SOURCE_CHANGED', 'Title markup changed or the source returned a challenge page.');
  const fields = {};
  for (const node of selectAll('.anisc-info .item-title', document)) {
    const name = firstText(node, '.item-head').replace(/:$/, '').toLowerCase();
    fields[name] = text(textContent(selectAll('.name', node)));
  }
  return {
    id,
    title,
    japaneseTitle: fields.japanese || null,
    aliases: (fields.synonyms || '').split(',').map(text).filter(Boolean),
    year: Number(fields.aired?.match(/\b(?:19|20)\d{2}\b/)?.[0]) || null,
    description: firstText(document, '.anisc-detail .film-description .text'),
    poster: selectOne('.anisc-poster img', document)?.attribs.src || null,
    status: fields.status || null,
  };
}

export function parseEpisodes(html) {
  const episodes = new Map();
  for (const item of selectAll('.ep-item', parseDocument(html))) {
    const id = item.attribs['data-id'];
    const number = item.attribs['data-number'];
    if (!/^[1-9]\d{0,11}$/.test(id || '') || !numberPattern.test(number || '')) continue;
    episodes.set(number, {
      id,
      number: Number(number),
      title: text(item.attribs.title || firstText(item, '.ep-name')),
      filler: /(?:^|\s)ssl-item-filler(?:\s|$)/.test(item.attribs.class),
    });
  }
  if (!episodes.size) throw new ScraperError('NO_EPISODES', 'No episodes were found.', 404);
  return [...episodes.values()].sort((a, b) => a.number - b.number);
}

export function parseServers(html, allowedHosts) {
  const servers = new Map();
  for (const item of selectAll('.server-item', parseDocument(html))) {
    const type = item.attribs['data-type'];
    const name = text(item.attribs['data-server-name']);
    if (!['sub', 'dub'].includes(type) || !name) continue;
    let embed;
    try {
      embed = publicUrl(Buffer.from(item.attribs['data-hash'] || '', 'base64').toString('utf8'));
    } catch {
      continue;
    }
    // Unknown players are deliberately excluded until a local extractor exists for them.
    if (!allowedHosts.has(embed.hostname)) continue;
    const provider = providerName(name);
    if (provider) servers.set(`${provider}:${type}`, { provider, name, type, embed: embed.href });
  }
  return [...servers.values()];
}

export function decodePlayer(html, key) {
  const blob = /window\.__P\s*=\s*["']([A-Za-z0-9+/=]+)["']/.exec(html)?.[1];
  if (!blob) throw new ScraperError('SOURCE_CHANGED', 'Player configuration is missing.');
  try {
    const bytes = Buffer.from(blob, 'base64');
    const mask = Buffer.from(key);
    for (let i = 0; i < bytes.length; i++) bytes[i] ^= mask[i % mask.length];
    const config = JSON.parse(bytes.toString('utf8'));
    const hls = publicUrl(config.src).href;
    if (!/\.m3u8(?:[?#]|$)/i.test(hls)) throw new Error('Unsupported media');
    return {
      hls,
      subtitles: (Array.isArray(config.subtitles) ? config.subtitles : []).flatMap((entry) => {
        try {
          return [
            {
              lang: text(entry.label || entry.lang).slice(0, 80) || 'Unknown',
              url: publicUrl(entry.src).href,
              default: entry.default === true,
            },
          ];
        } catch {
          return [];
        }
      }),
      intro: timing(config.skip?.intro),
      outro: timing(config.skip?.outro),
    };
  } catch {
    throw new ScraperError('SOURCE_CHANGED', 'Player configuration format changed.');
  }
}

function timing(value) {
  return Number.isFinite(value?.start) && Number.isFinite(value?.end) && value.start >= 0 && value.end > value.start + 1
    ? { start: value.start, end: value.end }
    : null;
}

export class HiAnimeSource {
  id = 'hianime';
  cache = new Cache();
  queue = Promise.resolve();
  queued = 0;
  nextRequestAt = 0;
  constructor({ origin = 'https://hianime.fm', read = readPublic } = {}) {
    this.origin = publicUrl(origin).origin;
    this.read = read;
    this.embedHosts = new Set(['zokoanime.video']);
  }
  async page(path) {
    const url = new URL(path, this.origin);
    requireValue(url.origin === this.origin, 'Invalid source path.');
    if (this.queued >= 24) throw new ScraperError('BUSY', 'The source request queue is full.', 503);
    this.queued++;
    const task = this.queue
      .then(async () => {
        const gap = this.read === readPublic ? Math.max(0, this.nextRequestAt - Date.now()) : 0;
        if (gap) await new Promise((resolve) => setTimeout(resolve, gap));
        this.nextRequestAt = Date.now() + 350;
        return expectOk(
          await this.read(url.href, { headers: { referer: `${this.origin}/`, 'x-requested-with': 'XMLHttpRequest' } }),
        );
      })
      .finally(() => {
        this.queued--;
      });
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    const result = await task;
    if (new URL(result.url).origin !== this.origin)
      throw new ScraperError('SOURCE_CHANGED', 'Source moved to a different origin.');
    return result.body.toString('utf8');
  }
  async fragment(path) {
    let data;
    try {
      data = JSON.parse(await this.page(path));
    } catch (error) {
      if (error instanceof ScraperError) throw error;
      throw new ScraperError('SOURCE_CHANGED', 'Source returned an invalid episode response.');
    }
    if (data.status !== true || typeof data.html !== 'string')
      throw new ScraperError('SOURCE_CHANGED', 'Episode response format changed.');
    return data.html;
  }
  search(query, page = 1) {
    requireValue(
      typeof query === 'string' && query.trim().length >= 2 && query.length <= 120,
      'Search must contain 2–120 characters.',
    );
    requireValue(Number.isInteger(page) && page >= 1 && page <= 50, 'Page must be between 1 and 50.');
    const params = new URLSearchParams({ keyword: query.trim(), page: String(page) });
    return this.cache.get(`search:${params}`, 300000, async () => ({
      source: this.id,
      page,
      ...parseSearch(await this.page(`/search?${params}`), this.origin),
    }));
  }
  details(id) {
    requireValue(slugPattern.test(id), 'Invalid title ID.');
    return this.cache.get(`details:${id}`, 3600000, async () => parseDetails(await this.page(`/${id}`), id));
  }
  episodes(id, refresh = false) {
    requireValue(slugPattern.test(id), 'Invalid title ID.');
    return this.cache.get(
      `episodes:${id}`,
      300000,
      async () => parseEpisodes(await this.fragment(`/api/theme/episode/list/${id.split('-').at(-1)}`)),
      refresh,
    );
  }
  async servers(id, number, refresh = false) {
    requireValue(numberPattern.test(String(number)), 'Invalid episode number.');
    const episode = (await this.episodes(id, refresh)).find((entry) => entry.number === Number(number));
    if (!episode) throw new ScraperError('NO_EPISODE', 'This episode is unavailable.', 404);
    return this.cache.get(
      `servers:${episode.id}`,
      300000,
      async () =>
        parseServers(await this.fragment(`/api/theme/episode/servers?episodeId=${episode.id}`), this.embedHosts),
      refresh,
    );
  }
  async stream(id, number, { type = 'sub', provider = '', refresh = false } = {}) {
    requireValue(['sub', 'dub'].includes(type), 'Invalid audio type.');
    requireValue(!provider || /^[a-z0-9-]{1,32}$/.test(provider), 'Invalid server.');
    const servers = await this.servers(id, number, refresh);
    const availableTypes = { sub: servers.some((s) => s.type === 'sub'), dub: servers.some((s) => s.type === 'dub') };
    const effectiveType = availableTypes[type] ? type : type === 'dub' ? 'sub' : 'dub';
    const candidates = servers.filter(
      (entry) => entry.type === effectiveType && (!provider || entry.provider === provider),
    );
    if (!candidates.length)
      throw new ScraperError('NO_SERVER', 'No supported server is available for this episode.', 404);
    let failure;
    for (const server of candidates) {
      try {
        const stream = await this.cache.get(
          `stream:${server.embed}`,
          60000,
          async () => {
            const result = expectOk(await this.read(server.embed, { headers: { referer: `${this.origin}/` } }));
            const embedOrigin = new URL(server.embed).origin;
            if (new URL(result.url).origin !== embedOrigin)
              throw new ScraperError('SOURCE_CHANGED', 'Player moved to an unsupported host.');
            const key = await this.cache.get(
              `key:${embedOrigin}`,
              300000,
              async () => {
                const decoder = expectOk(
                  await this.read(`${embedOrigin}/core/obfuscate.js`, { headers: { referer: server.embed } }),
                );
                // Read only a literal string; never evaluate upstream JavaScript.
                const value = /\bOBF_KEY\s*=\s*['"]([\w.-]{1,128})['"]/.exec(decoder.body.toString('utf8'))?.[1];
                if (!value) throw new ScraperError('SOURCE_CHANGED', 'Player decoder changed.');
                return value;
              },
              refresh,
            );
            return { ...decodePlayer(result.body.toString('utf8'), key), referer: `${embedOrigin}/` };
          },
          refresh,
        );
        return {
          ...stream,
          provider: server.provider,
          type: effectiveType,
          availableTypes,
          servers: servers.map(({ provider, type }) => ({ provider, type })),
          ...(type !== effectiveType ? { fallbackFrom: type } : {}),
        };
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }
}
