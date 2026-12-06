import { load } from 'cheerio';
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

export function parseSearch(html, origin) {
  const $ = load(html);
  const results = new Map();
  $('.film_list-wrap .flw-item').each((_, node) => {
    const card = $(node);
    const link = card.find('.film-name a').first();
    let url;
    try {
      url = new URL(link.attr('href'), origin);
    } catch {
      return;
    }
    const id = url.pathname.replace(/^\/(?:watch\/)?/, '');
    if (url.origin !== origin || !slugPattern.test(id) || !text(link.text())) return;
    const image = card.find('img.film-poster-img');
    results.set(id, {
      id,
      title: text(link.text()),
      japaneseTitle: text(link.attr('data-jname')) || null,
      poster: image.attr('data-src') || image.attr('src') || null,
      episodes: {
        sub: Number(text(card.find('.tick-sub').text())) || 0,
        dub: Number(text(card.find('.tick-dub').text())) || 0,
      },
      format: text(card.find('.fdi-item').first().text()) || null,
    });
  });
  if (!results.size && !$('.film_list-wrap, .no-results, .alert').length)
    throw new ScraperError('SOURCE_CHANGED', 'Search markup changed or the source returned a challenge page.');
  return {
    results: [...results.values()],
    hasNextPage: Boolean($('.pagination .page-item a[rel="next"], .pagination .page-item .fa-angle-right').length),
  };
}

export function parseDetails(html, id) {
  const $ = load(html);
  const title = text($('.anisc-detail .film-name').first().text());
  if (!title) throw new ScraperError('SOURCE_CHANGED', 'Title markup changed or the source returned a challenge page.');
  const fields = {};
  $('.anisc-info .item-title').each((_, node) => {
    fields[text($(node).find('.item-head').text()).replace(/:$/, '').toLowerCase()] = text(
      $(node).find('.name').text(),
    );
  });
  return {
    id,
    title,
    japaneseTitle: fields.japanese || null,
    aliases: (fields.synonyms || '').split(',').map(text).filter(Boolean),
    year: Number(fields.aired?.match(/\b(?:19|20)\d{2}\b/)?.[0]) || null,
    description: text($('.anisc-detail .film-description .text').first().text()),
    poster: $('.anisc-poster img').attr('src') || null,
    status: fields.status || null,
  };
}

export function parseEpisodes(html) {
  const $ = load(html);
  const episodes = new Map();
  $('.ep-item').each((_, node) => {
    const item = $(node);
    const id = item.attr('data-id');
    const number = item.attr('data-number');
    if (!/^[1-9]\d{0,11}$/.test(id || '') || !numberPattern.test(number || '')) return;
    episodes.set(number, {
      id,
      number: Number(number),
      title: text(item.attr('title') || item.find('.ep-name').text()),
      filler: item.hasClass('ssl-item-filler'),
    });
  });
  if (!episodes.size) throw new ScraperError('NO_EPISODES', 'No episodes were found.', 404);
  return [...episodes.values()].sort((a, b) => a.number - b.number);
}

export function parseServers(html, allowedHosts) {
  const $ = load(html);
  const servers = new Map();
  $('.server-item').each((_, node) => {
    const item = $(node);
    const type = item.attr('data-type');
    const name = text(item.attr('data-server-name'));
    if (!['sub', 'dub'].includes(type) || !name) return;
    let embed;
    try {
      embed = publicUrl(Buffer.from(item.attr('data-hash') || '', 'base64').toString('utf8'));
    } catch {
      return;
    }
    // Unknown players are deliberately excluded until a local extractor exists for them.
    if (!allowedHosts.has(embed.hostname)) return;
    const provider = providerName(name);
    if (provider) servers.set(`${provider}:${type}`, { provider, name, type, embed: embed.href });
  });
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
