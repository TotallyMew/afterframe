import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesCatalog, matchesVideoCategory, videoCategory, videoKindLabel } from '@afterframe/shared/discover';

test('videoCategory, matchesVideoCategory, and videoKindLabel strictly separate Anime from TV Shows and Movies', () => {
  const dune = { type: 'movie', originalLanguage: 'en', genreIds: [878, 12] };
  const severance = { type: 'tv', originalLanguage: 'en', genreIds: [18, 9648] };
  const arcane = { type: 'tv', originalLanguage: 'en', genreIds: [16, 10759] }; // Western animation stays TV
  const frieren = { type: 'tv', originalLanguage: 'ja', genreIds: [16, 10765] };
  const donghua = { type: 'tv', originalLanguage: 'zh', genreIds: [16, 10759] };
  const spiritedAway = { type: 'movie', originalLanguage: 'ja', genreIds: [16, 14] };
  const manga = { type: 'comic' };

  assert.equal(videoCategory(dune), 'movie');
  assert.equal(videoCategory(severance), 'tv');
  assert.equal(videoCategory(arcane), 'tv');
  assert.equal(videoCategory(frieren), 'anime');
  assert.equal(videoCategory(donghua), 'anime');
  assert.equal(videoCategory(spiritedAway), 'anime');
  assert.equal(videoCategory(manga), 'comic');

  assert.equal(matchesVideoCategory(frieren, 'tv'), false);
  assert.equal(matchesVideoCategory(frieren, 'anime'), true);
  assert.equal(matchesVideoCategory(donghua, 'tv'), false);
  assert.equal(matchesVideoCategory(donghua, 'anime'), true);
  assert.equal(matchesVideoCategory(arcane, 'tv'), true);
  assert.equal(matchesVideoCategory(arcane, 'anime'), false);
  assert.equal(matchesVideoCategory(spiritedAway, 'movie'), false);
  assert.equal(matchesVideoCategory(spiritedAway, 'anime'), true);
  assert.equal(matchesVideoCategory(dune, 'movie'), true);
  assert.equal(matchesVideoCategory(manga, 'all'), false);

  assert.equal(videoKindLabel(dune), 'Movie');
  assert.equal(videoKindLabel(severance), 'TV series');
  assert.equal(videoKindLabel(arcane), 'TV series');
  assert.equal(videoKindLabel(frieren), 'Anime');
  assert.equal(videoKindLabel(spiritedAway), 'Anime movie');
  assert.equal(videoKindLabel(manga), 'Manga');

  assert.equal(matchesCatalog({ originalLanguage: 'zh', genreIds: [16] }, { category: 'Anime' }), true);
  assert.equal(matchesCatalog({ originalLanguage: 'en', genreIds: [16] }, { category: 'Anime' }), false);
});
