// Shared category names keep TMDB, Archive and saved titles on the same filter controls.
export const categories = {
  Action: [28, 10759], Adventure: [12, 10759], Animation: [16], Comedy: [35], Crime: [80],
  Documentary: [99], Drama: [18], Family: [10751], Fantasy: [14, 10765], History: [36],
  Horror: [27], Music: [10402], Mystery: [9648], Romance: [10749], 'Science Fiction': [878, 10765],
  Thriller: [53], War: [10752, 10768], Western: [37],
};

export const archiveCategories = {
  Action: ['action', 'martial arts'], Adventure: ['adventure', 'swashbuckler'], Animation: ['animation', 'animated', 'cartoon'],
  Comedy: ['comedy', 'comedies', 'slapstick'], Crime: ['crime', 'film noir', 'gangster'], Documentary: ['documentary', 'documentaries'],
  Drama: ['drama'], Family: ['family', 'children'], Fantasy: ['fantasy'], History: ['history', 'historical'], Horror: ['horror'],
  Music: ['music', 'musical'], Mystery: ['mystery', 'detective'], Romance: ['romance', 'romantic'],
  'Science Fiction': ['science fiction', 'sci-fi', 'scifi'], Thriller: ['thriller', 'suspense'], War: ['war'], Western: ['western', 'westerns'],
};

export const sortOptions = { popular: 'Popular', newest: 'Newest', oldest: 'Oldest' };
export const browseGenres = { ...categories, Anime: [16] };

// Bound concurrent catalog lookups per request, independently of the size of the selection.
export const recommendationBatchSize = 8;

export function compareRecommendations(a, b) {
  return b.hits - a.hits || b.score - a.score || (b.item.popularity || 0) - (a.item.popularity || 0);
}

export function isAnime(originalLanguage, genreIds, originCountries) {
  // Co-produced anime can have English catalog language (for example, Edgerunners).
  const japaneseProduction = Array.isArray(originCountries) && originCountries.includes('JP');
  return (['ja', 'ko', 'zh'].includes(originalLanguage) || japaneseProduction) && Boolean(genreIds?.includes(16));
}

function resolveGenreIds(item) {
  if (!item) return undefined;
  if (Array.isArray(item.genreIds)) return item.genreIds;
  if (Array.isArray(item.genre_ids)) return item.genre_ids;
  if (Array.isArray(item.genres)) return item.genres.map(g => g?.id).filter(id => Number.isFinite(id));
  return undefined;
}

export function isAnimeTitle(item) {
  if (!item || item.type === 'comic') return false;
  const lang = item.originalLanguage ?? item.original_language;
  const countries = item.originCountries ?? item.origin_country
    ?? (Array.isArray(item.production_countries) ? item.production_countries.map(country => country?.iso_3166_1) : undefined);
  return isAnime(lang, resolveGenreIds(item), countries);
}

export function videoCategory(item) {
  if (!item || item.type === 'comic') return 'comic';
  if (isAnimeTitle(item)) return 'anime';
  return (item.type ?? item.media_type) === 'tv' ? 'tv' : 'movie';
}

export function matchesVideoCategory(item, filter) {
  if (!item || item.type === 'comic') return false;
  if (!filter || filter === 'all') return true;
  return videoCategory(item) === filter;
}

export function videoKindLabel(item) {
  if (!item) return 'Movie';
  if (item.type === 'comic') return 'Manga';
  const rawType = item.type ?? item.media_type;
  if (isAnimeTitle(item)) return rawType === 'movie' ? 'Anime movie' : 'Anime';
  return rawType === 'tv' ? 'TV series' : 'Movie';
}
export const runtimeRanges = {
  short: { max: 89, label: 'Under 90 min' },
  standard: { min: 90, max: 119, label: '90–119 min' },
  long: { min: 120, max: 149, label: '120–149 min' },
  epic: { min: 150, label: '150 min and up' },
};

export function catalogFilters(params) {
  const category = params.get('category');
  const decade = params.get('decade');
  const sort = params.get('sort');
  const year = name => /^(18[7-9]\d|19\d{2}|20\d{2})$/.test(params.get(name) || '') ? Number(params.get(name)) : 0;
  const rating = Number(params.get('imdb'));
  const runtime = params.get('runtime');
  return {
    category: Object.hasOwn(browseGenres, category) ? category : '',
    decade: /^(?:18[89]|19\d|20[0-2])0$/.test(decade || '') ? Number(decade) : 0,
    sort: Object.hasOwn(sortOptions, sort) ? sort : 'popular',
    from: year('from'), to: year('to'),
    imdb: rating > 0 && rating <= 10 ? Math.round(rating * 10) / 10 : 0,
    runtime: Object.hasOwn(runtimeRanges, runtime) ? runtime : '',
  };
}

function applyDateBounds(results, date, { decade, sort, from, to }) {
  const today = new Date().toISOString().slice(0, 10);
  const lowerYear = Math.max(decade || 0, from);
  const upperYear = Math.min(decade ? decade + 9 : Infinity, to || Infinity);
  if (sort === 'oldest' || lowerYear) results[`${date}.gte`] = `${lowerYear || 1888}-01-01`;
  const upper = Number.isFinite(upperYear) ? `${upperYear}-12-31` : today;
  results[`${date}.lte`] = upper < today ? upper : today;
}

function applyCollectionParams(results, type, date, collection) {
  if (collection === 'upcoming') {
    const now = Date.now();
    results[`${date}.gte`] = new Date(now + 86400000).toISOString().slice(0, 10);
    results[`${date}.lte`] = new Date(now + 30 * 86400000).toISOString().slice(0, 10);
    // Future premieres rarely have votes. Surface popular announcements without requiring ratings.
    results.sort_by = 'popularity.desc';
    delete results['vote_count.gte'];
  }
  if (collection === 'new') {
    const start = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    if (!results[`${date}.gte`] || results[`${date}.gte`] < start) results[`${date}.gte`] = start;
    results['vote_count.gte'] = type === 'movie' ? '15' : '5';
  }
  if (collection === 'gems') {
    Object.assign(results, { sort_by: 'vote_average.desc', 'vote_count.gte': '250', 'vote_count.lte': '2500', 'vote_average.gte': '7' });
  }
}

function applyRuntimeParams(results, runtime) {
  const range = runtimeRanges[runtime];
  if (range?.min) results['with_runtime.gte'] = range.min;
  if (range?.max) results['with_runtime.lte'] = range.max;
}

export function discoverParams(type, { category, extraCategory = '', decade, sort, from = 0, to = 0, runtime }, collection = '') {
  const date = type === 'tv' ? 'first_air_date' : 'primary_release_date';
  const results = {
    sort_by: { popular: 'popularity.desc', top: 'vote_average.desc', newest: `${date}.desc`, oldest: `${date}.asc` }[sort],
  };
  if (sort === 'top') results['vote_count.gte'] = type === 'tv' ? '150' : '300';
  if (category === 'Anime') {
    const extraGenres = extraCategory && extraCategory !== 'Anime' ? browseGenres[extraCategory] : null;
    const genre = type === 'tv' ? extraGenres?.at(-1) : extraGenres?.[0];
    results.with_genres = genre && genre !== 16 ? `16,${genre}` : '16';
    // Include English-language Japanese co-productions. The API also checks
    // language and origin against isAnimeTitle before returning each result.
    results.with_origin_country = 'JP|KR|CN|TW|HK';
  } else if (category) {
    results.with_genres = browseGenres[category].join('|');
  } else if (type === 'tv') {
    results.without_genres = '10763,10767';
  }
  applyDateBounds(results, date, { decade, sort, from, to });
  applyCollectionParams(results, type, date, collection);
  applyRuntimeParams(results, runtime);
  return results;
}

export function matchesCatalog(item, { category, decade, from, to }) {
  if (decade && (!item.year || Math.floor(Number(item.year) / 10) * 10 !== Number(decade))) return false;
  if ((from || to) && (!item.year || (from && Number(item.year) < Number(from)) || (to && Number(item.year) > Number(to)))) return false;
  if (!category) return true;
  if (category === 'Anime') return isAnimeTitle(item);
  if (item.genreIds?.some(id => browseGenres[category]?.includes(id))) return true;
  return item.categories?.includes(category) || item.genre === category || (item.genre === 'Film Noir' && ['Crime', 'Mystery'].includes(category));
}
