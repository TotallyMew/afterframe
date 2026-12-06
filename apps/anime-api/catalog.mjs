import { Cache } from './cache.mjs';
import { expectOk, readPublic } from './http.mjs';
import { ScraperError, requireValue } from './errors.mjs';

const query =
  'query($id:Int,$idMal:Int){Media(id:$id,idMal:$idMal,type:ANIME){id idMal title{english romaji native} startDate{year}}}';

export class CatalogResolver {
  cache = new Cache();
  constructor(source, read = readPublic) {
    this.source = source;
    this.read = read;
  }
  async resolve(kind, id) {
    requireValue(['anilist', 'mal'].includes(kind) && /^[1-9]\d{0,8}$/.test(String(id)), 'Invalid catalog identifier.');
    return this.cache.get(`match:${kind}:${id}`, 3600000, async () => {
      const body = JSON.stringify({ query, variables: { [kind === 'mal' ? 'idMal' : 'id']: Number(id) } });
      const response = expectOk(
        await this.read('https://graphql.anilist.co', {
          method: 'POST',
          body,
          headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
        }),
      );
      let media;
      try {
        media = JSON.parse(response.body.toString('utf8')).data?.Media;
      } catch {
        /* Handled below */
      }
      if (!Number.isSafeInteger(media?.idMal) || media.idMal < 1)
        throw new ScraperError('NO_MAPPING', 'No verified MAL mapping exists for this title.', 404);
      // The exact MAL ID in the source's own embed proves the match. A similar name is insufficient.
      const candidates = new Map();
      for (const title of [
        ...new Set(
          [media.title?.english, media.title?.romaji].filter(
            (value) => typeof value === 'string' && value.trim().length >= 2,
          ),
        ),
      ]) {
        const found = await this.source.search(title.slice(0, 120));
        for (const entry of found.results) candidates.set(entry.id, entry);
      }
      const normalize = (value) =>
        String(value || '')
          .normalize('NFKC')
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, '');
      const names = new Set(
        Object.values(media.title || {})
          .filter(Boolean)
          .map(normalize),
      );
      const ranked = [...candidates.values()].sort(
        (a, b) =>
          Number(names.has(normalize(b.title)) || names.has(normalize(b.japaneseTitle))) -
          Number(names.has(normalize(a.title)) || names.has(normalize(a.japaneseTitle))),
      );
      for (const candidate of ranked.slice(0, 8)) {
        try {
          const episodes = await this.source.episodes(candidate.id);
          const servers = await this.source.servers(candidate.id, episodes[0].number);
          const verified = servers.some((server) => {
            const path = new URL(server.embed).pathname;
            return new RegExp(`^/stream/mal/${media.idMal}/[1-9]\\d*(?:\\.\\d+)?/(?:sub|dub)$`).test(path);
          });
          if (verified)
            return {
              source: this.source.id,
              id: candidate.id,
              title: candidate.title,
              anilistId: media.id,
              malId: media.idMal,
            };
        } catch (error) {
          if (!(error instanceof ScraperError) || !['NO_EPISODES', 'NO_EPISODE', 'NOT_FOUND'].includes(error.code))
            throw error;
        }
      }
      throw new ScraperError('NO_MATCH', 'No source title with a verified MAL ID was found.', 404);
    });
  }
}
