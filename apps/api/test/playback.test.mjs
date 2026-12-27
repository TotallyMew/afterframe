import assert from 'node:assert/strict';
import test from 'node:test';
import { activeSkipSegment, bufferedIntervals, completionReached, movieDurationMismatch, samplePlayback, viewingSession } from '@afterframe/shared/playback';
import { findSubtitles, isClosedCaptionSubtitle, isDubScriptSubtitle, isForcedSubtitle, isHearingImpairedSubtitle, isSparseSubtitleTrack, loadSubtitle, orderTracksForAudio, playbackLanguage, samePlaybackLanguage } from '@afterframe/shared/subtitles';
import {
  isReasonableSegment,
  loadSegments,
  mergeSkipCandidates,
  parseAniSkipPayload,
  parseIntroDbPayload,
  parseSkipDbPayload,
  parseTheIntroDbPayload,
} from '../catalog/segments.mjs';
import { stripAnimeSeasonTitle } from '../catalog/discovery.mjs';

test('a large runtime discrepancy is flagged while ordinary release differences remain playable', () => {
  assert.equal(movieDurationMismatch(173, 86 * 60 + 3), true);
  assert.equal(movieDurationMismatch(100, 113 * 60), false);
  assert.equal(movieDurationMismatch(36, 50 * 60), false);
  assert.equal(movieDurationMismatch(undefined, 86 * 60), false);
  assert.equal(movieDurationMismatch(173, Infinity), false);
});

test('credits follow matched segments and preserve gaps between them', () => {
  const first = { kind: 'credits', start: 80, end: 85 };
  const last = { kind: 'credits', start: 95, end: 100 };
  const segments = [first, last];
  const at = (currentTime, duration = 100) => activeSkipSegment(segments, { currentTime, duration });
  assert.equal(at(79.9), undefined);
  assert.equal(at(80), first);
  assert.equal(at(90), undefined);
  assert.equal(at(95), last);
  assert.equal(at(95, 99), undefined);
  assert.equal(at(100), undefined);
});

test('buffered intervals preserve unbuffered gaps and clamp to the media duration', () => {
  const buffered = { length: 2, start: index => [0, 30][index], end: index => [10, 60][index] };
  assert.deepEqual(bufferedIntervals(buffered, 50), [[0, 20], [60, 100]]);
  assert.deepEqual(bufferedIntervals(buffered, NaN), []);
  assert.deepEqual(bufferedIntervals(undefined, 50), []);
});

test('seeking into credits does not establish watching coverage', () => {
  const tracking = viewingSession();
  const credits = [{ kind: 'credits', start: 90, end: 100 }];
  samplePlayback(tracking, { currentTime: 0 }, 0);
  samplePlayback(tracking, { currentTime: 90, seeking: true }, 1000);
  assert.equal(completionReached(tracking.ranges, { currentTime: 90, duration: 100 }, credits), false);
  assert.equal(completionReached([[0, 89]], { currentTime: 90, duration: 100 }, credits), true);
});

test('orderTracksForAudio prioritizes English dub/CC tracks over Japanese-sub tracks when watching dub', () => {
  assert.equal(isClosedCaptionSubtitle('Show.S01E01.en[cc].srt'), true);
  assert.equal(isDubScriptSubtitle('Show.S01E01.English.Dub.CC.srt'), true);
  const tracks = [
    { url: 'emnex-jp', language: 'English', release: 'English (Emnex)', subScript: true },
    { url: 'os-jp', language: 'English', release: 'Show.S01E01.JAPANESE.WEBRip.NF.en' },
    { url: 'os-cc', language: 'English', release: 'Show.S01E01.WEBRip.en[cc]', closedCaption: true },
    { url: 'os-dub', language: 'English', release: 'Show.S01E01.English.Dub', dubScript: true },
    { url: 'os-forced', language: 'English', release: 'Show.S01E01.Forced', forced: true },
  ];
  assert.deepEqual(
    orderTracksForAudio(tracks, { language: 'English', preferDubCaptions: true }).map(t => t.url),
    ['os-dub', 'os-cc', 'os-jp', 'os-forced', 'emnex-jp'],
  );
  assert.deepEqual(
    orderTracksForAudio(tracks, { language: 'English', preferDubCaptions: false }).map(t => t.url),
    ['emnex-jp', 'os-jp', 'os-dub', 'os-cc', 'os-forced'],
  );
});

test('remembered subtitle language matches provider names and language codes', () => {
  assert.equal(playbackLanguage('en-US'), 'English');
  assert.equal(samePlaybackLanguage('eng', 'English'), true);
  assert.equal(samePlaybackLanguage('ENGLISH', 'en'), true);
  assert.equal(samePlaybackLanguage('Spanish', 'English'), false);
  assert.equal(samePlaybackLanguage('English', ''), false);
});

test('forced and SDH subtitle detection handles release names without false positives on titles', () => {
  assert.equal(isForcedSubtitle('Sicario.2015.HD-TS.Non English Parts Only.srt', 'Sicario'), true);
  assert.equal(isForcedSubtitle('HD-TS.XVID.AC3 (Foreign parts only)', 'Sicario'), true);
  assert.equal(isForcedSubtitle('Narcos.S01E01.English.Forced.srt', 'Narcos'), true);
  assert.equal(isForcedSubtitle('Narcos.S01E01.Spanish.Parts.Only.srt', 'Narcos'), true);
  assert.equal(isForcedSubtitle('English (Signs & Songs)'), true);
  assert.equal(isForcedSubtitle('Forced.Vengeance.1982.1080p.BluRay.srt', 'Forced Vengeance'), false);
  assert.equal(isForcedSubtitle('Forced.Vengeance.1982.1080p.BluRay.Forced.srt', 'Forced Vengeance'), true);
  assert.equal(isForcedSubtitle('Sicario.2015.720p.BluRay.x264-SPARKS.srt', 'Sicario'), false);

  assert.equal(isHearingImpairedSubtitle('Sicario.2015.720p.BluRay.x264-SPARKS.HI.srt'), true);
  assert.equal(isHearingImpairedSubtitle('Sicario.2015.1080p.SDH.srt'), true);
  assert.equal(isHearingImpairedSubtitle('Say.Hi.2020.1080p.BluRay.srt'), false);
});

test('findSubtitles enriches OpenSubtitles tracks with explicit isForced/isHearingImpaired flags and appends missing forced tracks', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/movie/tt3397884.json')) {
      return new Response(JSON.stringify({
        subtitles: [
          {
            id: '1',
            url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1001',
            lang: 'eng',
            subtitleFileName: 'Sicario.2015.720p.BluRay.x264-SPARKS.srt',
            movieReleaseName: 'Sicario.2015.720p.BluRay.x264-SPARKS',
          },
          {
            id: '2',
            url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1002',
            lang: 'eng',
            subtitleFileName: 'Sicario.2015.BluRay.srt',
            movieReleaseName: 'Sicario.2015.BluRay',
          },
        ],
      }), { status: 200 });
    }
    if (url.startsWith('https://subs.bright67.online/search')) {
      return new Response(JSON.stringify([
        {
          id: '1002',
          url: 'https://subs.bright67.online/c/abc/id/1002?format=srt',
          format: 'srt',
          display: 'English',
          isForced: true,
          isHearingImpaired: false,
          release: 'Sicario.2015.BluRay',
        },
        {
          id: '1003',
          url: 'https://subs.bright67.online/c/abc/id/1003?format=srt',
          format: 'srt',
          display: 'English',
          isForced: true,
          isHearingImpaired: true,
          release: 'Sicario.2015.Foreign.Parts.Only',
        },
        {
          id: '1004',
          url: 'https://subs.bright67.online/c/abc/id/1004?format=srt',
          format: 'srt',
          display: 'English',
          isForced: true,
          qualityWarnings: ['no-timed-cues-detected'],
          release: 'Broken.Forced',
        },
      ]), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const tracks = await findSubtitles({ id: 273481, type: 'movie', imdb: 'tt3397884', title: 'Sicario' }, null, AbortSignal.timeout(5000));
    assert.equal(tracks.length, 3);
    // Non-forced full track comes first and preserves extracted release group
    assert.equal(tracks[0].url, 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1001');
    assert.equal(tracks[0].forced, undefined);
    assert.equal(tracks[0].releaseGroup, 'sparks');
    // OpenSubtitles track with plain filename inherits isForced: true from secondary match on file ID 1002
    assert.equal(tracks[1].url, 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1002');
    assert.equal(tracks[1].forced, true);
    // Extra forced track (1003) is appended while broken cue track (1004) is skipped
    assert.equal(tracks[2].url, 'https://subs.bright67.online/c/abc/id/1003?format=srt');
    assert.equal(tracks[2].forced, true);
    assert.equal(tracks[2].hearingImpaired, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('findSubtitles treats Bright67 400 "No subtitles found" as empty and falls back to absolute S1 episode for multi-season anime', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/series/tt0121220:3:11.json')) {
      return Response.json({ subtitles: [] });
    }
    if (url.startsWith('https://subs.bright67.online/search?id=12971&season=3&episode=11')) {
      return Response.json({ code: 400, message: 'No subtitles found' }, { status: 400 });
    }
    if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/series/tt0121220:1:85.json')) {
      return Response.json({
        subtitles: [
          {
            id: '10',
            url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/2085',
            lang: 'eng',
            subtitleFileName: 'DBZ - 085 - The Renewed Goku.srt',
          },
        ],
      });
    }
    if (url.startsWith('https://subs.bright67.online/search?id=12971&season=1&episode=85')) {
      return Response.json([]);
    }
    if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/series/tt0121220:3:12.json')) {
      return Response.json({
        subtitles: [
          {
            id: '11',
            url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/3012',
            lang: 'pob',
            subtitleFileName: 'DBZ - S03E12.srt',
          },
        ],
      });
    }
    if (url.startsWith('https://subs.bright67.online/search?id=12971&season=3&episode=12')) {
      return Response.json({ code: 400, message: 'No subtitles found' }, { status: 400 });
    }
    if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/series/tt0121220:1:86.json')) {
      return Response.json({
        subtitles: [
          {
            id: '11',
            url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/3012',
            lang: 'pob',
            subtitleFileName: 'DBZ - S03E12.srt',
          },
          {
            id: '12',
            url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/2086',
            lang: 'eng',
            subtitleFileName: 'DBZ - 086 - The End of Vegeta.srt',
          },
        ],
      });
    }
    if (url.startsWith('https://subs.bright67.online/search?id=12971&season=1&episode=86')) {
      return Response.json([]);
    }
    if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/series/tt9999999:3:11.json')) {
      return Response.json({ subtitles: [] });
    }
    if (url.startsWith('https://subs.bright67.online/search?id=99999&season=3&episode=11')) {
      return Response.json({ code: 400, message: 'No subtitles found' }, { status: 400 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const dbz = {
      id: 12971,
      type: 'tv',
      imdb: 'tt0121220',
      title: 'Dragon Ball Z',
      originalLanguage: 'ja',
      genreIds: [16],
      seasons: [
        { season_number: 1, episode_count: 39 },
        { season_number: 2, episode_count: 35 },
        { season_number: 3, episode_count: 33 },
      ],
    };
    const ep85 = await findSubtitles(dbz, { season: 3, number: 11 }, AbortSignal.timeout(5000));
    assert.equal(ep85.length, 1);
    assert.equal(ep85[0].language, 'English');
    assert.equal(ep85[0].release, 'DBZ - 085 - The Renewed Goku');

    const ep86 = await findSubtitles(dbz, { season: 3, number: 12 }, AbortSignal.timeout(5000));
    assert.equal(ep86.length, 2);
    assert.deepEqual(ep86.map(t => t.language), ['English', 'Portuguese (Brazil)']);

    requested.length = 0;
    const drama = {
      id: 99999,
      type: 'tv',
      imdb: 'tt9999999',
      title: 'Regular Drama',
      originalLanguage: 'en',
      genreIds: [18],
      seasons: [
        { season_number: 1, episode_count: 10 },
        { season_number: 2, episode_count: 10 },
        { season_number: 3, episode_count: 10 },
      ],
    };
    const empty = await findSubtitles(drama, { season: 3, number: 11 }, AbortSignal.timeout(5000));
    assert.deepEqual(empty, []);
    assert.equal(requested.some(url => url.includes(':1:') || url.includes('season=1')), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a new signed-in session receives the account’s playback language settings', async () => {
  const oldDatabase = process.env.AFTERFRAME_DB;
  const oldPostgres = process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
  process.env.AFTERFRAME_DB = ':memory:';
  delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
  let accountApi;
  try {
    ({ accountApi } = await import('../accounts/accounts.mjs'));
  } finally {
    if (oldDatabase === undefined) delete process.env.AFTERFRAME_DB;
    else process.env.AFTERFRAME_DB = oldDatabase;
    if (oldPostgres === undefined) delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
    else process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = oldPostgres;
  }
  let session;
  const response = { setHeader: (_, value) => { session = value.split(';')[0]; } };
  const post = (action, body, cookie) => accountApi({ method: 'POST', headers: { cookie } }, response, `/api/account/${action}`, body);
  const credentials = { username: 'language-test', password: 'fixture-only-password' };
  const registration = await post('create', credentials);
  assert.equal(registration.code, 201);
  const entry = { accountId: registration.body.account.id, kind: 'preferences' };
  for (const [key, value] of [['subtitleLanguage', 'English'], ['audioLanguage', 'Japanese']]) {
    assert.equal((await post('library', { ...entry, key, value }, session)).code, 200);
  }
  assert.equal((await post('library', { ...entry, key: 'subtitleLanguage', value: 'a'.repeat(61) }, session)).code, 400);
  const otherDevice = await post('signin', credentials);
  assert.equal(otherDevice.code, 200);
  assert.deepEqual({ ...otherDevice.body.library.preferences }, { subtitleLanguage: 'English', audioLanguage: 'Japanese' });
});

test('skip segment sanity guards reject oversized or misplaced intros and credits', () => {
  const episodeSec = 57 * 60 + 48; // 3468s (e.g. Black Bird S1E1)
  assert.equal(isReasonableSegment('intro', 120, 210, episodeSec), true);
  assert.equal(isReasonableSegment('intro', 120, 500, episodeSec), false); // > 180s
  assert.equal(isReasonableSegment('intro', 2000, 2060, episodeSec), false); // starts past 35%
  assert.equal(isReasonableSegment('credits', 3300, 3468, episodeSec), true);
  assert.equal(isReasonableSegment('credits', 1000, 1100, episodeSec), false); // starts before 65%
});

test('anime season suffix stripping extracts parent series title and season number', () => {
  assert.deepEqual(stripAnimeSeasonTitle('Blue Box Season 2'), { baseTitle: 'Blue Box', season: 2 });
  assert.deepEqual(stripAnimeSeasonTitle('Frieren: 2nd Season'), { baseTitle: 'Frieren', season: 2 });
  assert.deepEqual(stripAnimeSeasonTitle('Firefly Wedding'), { baseTitle: 'Firefly Wedding', season: null });
});

test('multi-source skip parser & merger combines SkipDB, IntroDB, TheIntroDB, and AniSkip with consensus promotion', () => {
  const durationSec = 3180; // Dexter S1E1 (53:00)
  const durationMs = durationSec * 1000;

  const theIntroDb = parseTheIntroDbPayload({
    type: 'tv',
    group_duration_ms: 3183180, // 3.18s delta -> valid manual intro
    intro: [{ start_ms: null, end_ms: 21586, confidence: 0.8245, submission_count: 2 }],
    recap: [{ start_ms: 114000, end_ms: 284000, confidence: 0.6, submission_count: 1 }],
  }, 'tv', durationMs);
  assert.equal(theIntroDb.length, 1);
  assert.equal(theIntroDb[0].kind, 'intro');
  assert.equal(theIntroDb[0].autoSkip, false);

  const skipDb = parseSkipDbPayload({
    segments: {
      intro: null,
      recap: null,
      outro: { start_ms: 3085100, end_ms: 3180000, adjusted: true, offset_ms: -3200, match: 'shifted', confidence: 0.82 },
    },
  }, durationSec);
  assert.equal(skipDb.length, 1);
  assert.equal(skipDb[0].kind, 'credits');
  assert.equal(skipDb[0].source, 'skipdb');
  assert.equal(skipDb[0].autoSkip, true);

  const introDb = parseIntroDbPayload({
    intro: { start_ms: 1000, end_ms: 28000, confidence: 1, submission_count: 1 },
    recap: null,
    outro: { start_ms: 3088000, end_ms: 3190000, confidence: 1, submission_count: 1 },
  }, durationSec);
  assert.equal(introDb.length, 2);
  assert.equal(introDb[1].end, 3180); // Clamped to durationSec

  // Merging picks TheIntroDB intro (higher multi-vote score) AND SkipDB outro (corroborated by IntroDB within 3s)
  const merged = mergeSkipCandidates([...theIntroDb, ...skipDb, ...introDb], durationSec);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].kind, 'intro');
  assert.equal(merged[0].source, 'theintrodb');
  assert.equal(merged[1].kind, 'credits');
  assert.equal(merged[1].source, 'skipdb');
  assert.equal(merged[1].autoSkip, true);

  // Two manual-only sources agreeing within ±4s promote autoSkip to true
  const consensus = mergeSkipCandidates([
    { kind: 'intro', start: 229, end: 246.5, autoSkip: false, source: 'skipdb', score: 60 },
    { kind: 'intro', start: 228.6, end: 246.5, autoSkip: false, source: 'introdb', score: 64 },
  ], 3500);
  assert.equal(consensus[0].autoSkip, true);

  // AniSkip accepts op/ed and mixed-op/mixed-ed, preferring exact episodeLength and downgrading minor drift to manual
  const aniSkip = parseAniSkipPayload({
    found: true,
    results: [
      { skipType: 'op', interval: { startTime: 54.7, endTime: 145.1 }, episodeLength: 1435.1 },
      { skipType: 'mixed-ed', interval: { startTime: 1338.2, endTime: 1428.2 }, episodeLength: 1441.0 },
    ],
  }, 1435);
  assert.equal(aniSkip.length, 2);
  assert.equal(aniSkip[0].autoSkip, true);
  assert.equal(aniSkip[1].kind, 'credits');
  assert.equal(aniSkip[1].autoSkip, false); // 6s drift -> manual skip only

  // Exact-length AniSkip ED outranks even corroborated shorter TV preview outros on anime
  const animeMerged = mergeSkipCandidates([
    ...parseAniSkipPayload({
      found: true,
      results: [{ skipType: 'ed', interval: { startTime: 1338.255, endTime: 1428.255 }, episodeLength: 1435.028 }],
    }, 1435),
    ...parseSkipDbPayload({
      segments: { outro: { start_ms: 1424700, end_ms: 1435000, match: 'exact', confidence: 0.9 } },
    }, 1435),
    ...parseTheIntroDbPayload({
      type: 'tv',
      group_duration_ms: 1435467,
      credits: [{ start_ms: 1424843, end_ms: 1434043, confidence: 0.84, submission_count: 2 }],
    }, 'tv', 1435000),
  ], 1435);
  assert.equal(animeMerged[0].source, 'aniskip');
  assert.equal(animeMerged[0].start, 1338.255);

  // Hannibal S2E3-style 30s end-card runtime delta keeps intro as manual skip but still excludes unverified credits
  const hannibal = parseTheIntroDbPayload({
    type: 'tv',
    group_duration_ms: 2590000,
    intro: [{ start_ms: 538000, end_ms: 561000, confidence: 0.9744, submission_count: 4 }],
    credits: [{ start_ms: 2520000, end_ms: null, confidence: 0.9, submission_count: 3 }],
  }, 'tv', 2560000);
  assert.equal(hannibal.length, 1);
  assert.equal(hannibal[0].kind, 'intro');
  assert.equal(hannibal[0].autoSkip, false);

  // Preview segments from SkipDB/TheIntroDB & IntroDB post_credits outro clamping
  const withPreview = parseSkipDbPayload({
    segments: {
      outro: { start_ms: 1330000, end_ms: 1420000, match: 'exact', confidence: 0.9 },
      preview: { start_ms: 1420000, end_ms: 1435000, match: 'exact', confidence: 0.9 },
    },
  }, 1435);
  assert.deepEqual(withPreview.map(s => s.kind), ['credits', 'preview']);

  const clampedOutro = parseIntroDbPayload({
    outro: { start_ms: 1350000, end_ms: 1435000, confidence: 1, submission_count: 2 },
    post_credits: { start_ms: 1425000, end_ms: 1435000 },
  }, 1435);
  assert.equal(clampedOutro[0].kind, 'credits');
  assert.equal(clampedOutro[0].end, 1425);
  assert.equal(clampedOutro[0].autoSkip, false);
});

test('Wayward Pines CineSrc cuts skip the title sequence and keep the last scene', async () => {
  for (const [episode, duration, start, end, credits] of [
    [1, 2622334, 412.33, 457.097, 2583],
    [2, 2633834, 215.17, 259.511, 2594],
  ]) {
    const result = await loadSegments(new URLSearchParams({
      type: 'tv', id: '53425', source: 'cinesrc', season: '2', episode: String(episode), duration: String(duration),
    }));
    assert.deepEqual(result.body.segments, [
      { kind: 'intro', start, end, source: 'verified', autoSkip: true },
      { kind: 'credits', start: credits, end: duration / 1000, source: 'verified', autoSkip: true },
    ]);
  }
});

test('a shorter release with matching credits length cannot veto the exact intro or cut off dialogue', () => {
  const duration = 2622.334;
  const exact = parseTheIntroDbPayload({
    type: 'tv', group_duration_ms: 2622000,
    intro: [{ start_ms: 412330, end_ms: 457097, confidence: 0.99, submission_count: 10 }],
    credits: [{ start_ms: 2583000, end_ms: null, confidence: 0.6, submission_count: 1 }],
  }, 'tv', duration * 1000);
  const shorter = {
    intro: { start_ms: 391330, end_ms: 433560 },
    outro: { start_ms: 2472480, end_ms: 2511930 },
  };
  const merge = data => mergeSkipCandidates([...exact, ...parseIntroDbPayload(data, duration)], duration);
  assert.deepEqual(merge(shorter), [
    { kind: 'intro', start: 412.33, end: 457.097, source: 'theintrodb', autoSkip: true },
    { kind: 'credits', start: 2583, end: duration, source: 'theintrodb', autoSkip: false },
  ]);
  assert.equal(merge({}).length, 1);
  for (const other of [
    { ...shorter, post_credits: { start_ms: 2511930 } },
    { ...shorter, outro: { start_ms: 2472480, end_ms: 2540000 } },
  ]) {
    const [intro, credits] = merge(other);
    assert.equal(intro.autoSkip, false);
    assert.equal(credits.source, 'introdb');
    assert.equal(credits.autoSkip, false);
  }
});

test('conflicting TV cuts demote autoSkip to manual while keeping unconflicted consensus', () => {
  // Multi-cut conflict (like FROM S1E2): TheIntroDB + SkipDB exact match vs IntroDB +6.4s bumper offset -> manual skip only
  const fromS1E2DurationSec = 2956;
  const fromS1E2 = mergeSkipCandidates([
    ...parseTheIntroDbPayload({
      type: 'tv',
      group_duration_ms: 2956000,
      intro: [{ start_ms: 150114, end_ms: 267201, confidence: 0.85, submission_count: 21 }],
    }, 'tv', fromS1E2DurationSec * 1000),
    ...parseSkipDbPayload({
      segments: {
        intro: { start_ms: 150000, end_ms: 269000, adjusted: false, offset_ms: 0, match: 'exact', confidence: 0.9 },
      },
    }, fromS1E2DurationSec),
    ...parseIntroDbPayload({
      intro: { start_ms: 156500, end_ms: 276500, confidence: 1, submission_count: 2 },
    }, fromS1E2DurationSec),
  ], fromS1E2DurationSec);
  assert.equal(fromS1E2.length, 1);
  assert.equal(fromS1E2[0].kind, 'intro');
  assert.equal(fromS1E2[0].autoSkip, false);

  // Two-source conflict (like FROM S1E1): exact-cut TheIntroDB vs IntroDB +6.8s -> manual skip only
  const fromS1E1 = mergeSkipCandidates([
    ...parseTheIntroDbPayload({
      type: 'tv',
      group_duration_ms: 3145000,
      intro: [{ start_ms: 454196, end_ms: 572656, confidence: 0.85, submission_count: 20 }],
    }, 'tv', 3145000),
    ...parseIntroDbPayload({
      intro: { start_ms: 461000, end_ms: 584000, confidence: 1, submission_count: 1 },
    }, 3145),
  ], 3145);
  assert.equal(fromS1E1.length, 1);
  assert.equal(fromS1E1[0].autoSkip, false);

  // Standalone IntroDB never auto-skips even with high confidence and multiple submissions
  const standaloneIntroDb = parseIntroDbPayload({
    intro: { start_ms: 156500, end_ms: 276500, confidence: 1, submission_count: 5 },
  }, 2956);
  assert.equal(standaloneIntroDb[0].autoSkip, false);

  // Single-submission TheIntroDB never auto-skips on its own
  const singleVoteTheIntroDb = parseTheIntroDbPayload({
    type: 'tv',
    group_duration_ms: 2956000,
    intro: [{ start_ms: 150000, end_ms: 267000, confidence: 0.95, submission_count: 1 }],
  }, 'tv', 2956000);
  assert.equal(singleVoteTheIntroDb[0].autoSkip, false);

  // Shifted SkipDB timings never auto-skip intro/recap, while shifted outro remains eligible
  const shiftedSkipDb = parseSkipDbPayload({
    segments: {
      intro: { start_ms: 150000, end_ms: 269000, adjusted: true, offset_ms: -5000, match: 'shifted', confidence: 0.85 },
      recap: { start_ms: 0, end_ms: 111000, adjusted: true, offset_ms: -5000, match: 'shifted', confidence: 0.85 },
      outro: { start_ms: 2890000, end_ms: 2956000, adjusted: true, offset_ms: -5000, match: 'shifted', confidence: 0.85 },
    },
  }, 2956);
  assert.equal(shiftedSkipDb.find(s => s.kind === 'intro')?.autoSkip, false);
  assert.equal(shiftedSkipDb.find(s => s.kind === 'recap')?.autoSkip, false);
  assert.equal(shiftedSkipDb.find(s => s.kind === 'credits')?.autoSkip, true);

  // Unconflicted agreement between TheIntroDB and IntroDB within ±4s still enables autoSkip
  const agreed = mergeSkipCandidates([
    ...parseTheIntroDbPayload({
      type: 'tv',
      group_duration_ms: 2956000,
      intro: [{ start_ms: 150000, end_ms: 267000, confidence: 0.85, submission_count: 5 }],
    }, 'tv', 2956000),
    ...parseIntroDbPayload({
      intro: { start_ms: 151000, end_ms: 268000, confidence: 1, submission_count: 2 },
    }, 2956),
  ], 2956);
  assert.equal(agreed.length, 1);
  assert.equal(agreed[0].autoSkip, true);
});

test('a new signed-in session receives synced subtitle track, series release group, and timing', async () => {
  const oldDatabase = process.env.AFTERFRAME_DB;
  const oldPostgres = process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
  process.env.AFTERFRAME_DB = ':memory:';
  delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
  let accountApi;
  try {
    ({ accountApi } = await import('../accounts/accounts.mjs'));
  } finally {
    if (oldDatabase === undefined) delete process.env.AFTERFRAME_DB;
    else process.env.AFTERFRAME_DB = oldDatabase;
    if (oldPostgres === undefined) delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
    else process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = oldPostgres;
  }
  let session;
  const response = { setHeader: (_, value) => { session = value.split(';')[0]; } };
  const post = (action, body, cookie) => accountApi({ method: 'POST', headers: { cookie } }, response, `/api/account/${action}`, body);
  const credentials = { username: 'subtitle-sync-test', password: 'fixture-only-password' };
  const registration = await post('create', credentials);
  assert.equal(registration.code, 201);
  const accountId = registration.body.account.id;
  const now = Date.now();

  const epChoice = {
    url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1001',
    language: 'English',
    release: 'From.S01E07.1080p.WEB-DL-ION10',
    releaseGroup: 'ion10',
    provider: 'cinesrc',
    source: 'server-a',
    offset: -1.5,
    timingRate: 1.002,
    updated: now,
  };
  const seriesChoice = {
    language: 'English',
    releaseGroup: 'ion10',
    provider: 'cinesrc',
    source: 'server-a',
    updated: now,
  };
  assert.equal((await post('library', { accountId, kind: 'subtitles', key: 'tv-124364/cinesrc-s1e7', value: epChoice, at: now }, session)).code, 200);
  assert.equal((await post('library', { accountId, kind: 'subtitles', key: 'tv-124364', value: seriesChoice, at: now }, session)).code, 200);

  // Rejects invalid URLs and out-of-range timing offsets
  assert.equal((await post('library', { accountId, kind: 'subtitles', key: 'tv-124364/cinesrc-s1e7', value: { ...epChoice, url: 'javascript:alert(1)' }, at: now + 1 }, session)).code, 400);
  assert.equal((await post('library', { accountId, kind: 'subtitles', key: 'tv-124364/cinesrc-s1e7', value: { ...epChoice, offset: 45 }, at: now + 1 }, session)).code, 400);

  const otherDevice = await post('signin', credentials);
  assert.equal(otherDevice.code, 200);
  assert.deepEqual({ ...otherDevice.body.library.subtitles['tv-124364/cinesrc-s1e7'] }, epChoice);
  assert.deepEqual({ ...otherDevice.body.library.subtitles['tv-124364'] }, seriesChoice);
});

test('findSubtitles keeps continuous TMDB episode numbers, retains extra Bright67/ASS tracks, parses ASS, and detects sparse stubs', async () => {
  const originalFetch = globalThis.fetch;
  const assSample = [
    '[Script Info]',
    'PlayResX: 1280',
    'PlayResY: 720',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.00,0:00:04.50,Default,,0,0,0,,{\\an8\\pos(640,100)}Hello, world!\\NSecond line',
    'Dialogue: 0,0:00:05.00,0:00:08.00,Sign,,0,0,0,,{\\p1}m 0 0 l 10 10',
  ].join('\n');

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/series/tt0409591:2:53.json')) {
      return Response.json({ subtitles: [] });
    }
    if (url.startsWith('https://subs.bright67.online/search?id=46260&season=2&episode=53')) {
      return Response.json({ code: 400, message: 'No subtitles found' }, { status: 400 });
    }
    if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/series/tt0409591:1:53.json')) {
      return Response.json({
        subtitles: [
          { id: '1', url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/5053', lang: 'eng', subtitleFileName: 'Naruto.053.srt' },
        ],
      });
    }
    if (url.startsWith('https://subs.bright67.online/search?id=46260&season=1&episode=53')) {
      return Response.json([
        { id: '9001', url: 'https://subs.bright67.online/c/abc/id/9001?format=ass', format: 'ass', display: 'English', release: '[SubGroup] Naruto - 053.ass' },
        { id: '9002', url: 'https://subs.bright67.online/c/abc/id/9002?format=srt', format: 'srt', display: 'Spanish', release: 'Naruto.053.es.srt' },
      ]);
    }
    if (url === 'https://subs.bright67.online/c/abc/id/9001?format=ass') {
      return new Response(assSample, { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const naruto = {
      id: 46260, type: 'tv', imdb: 'tt0409591', title: 'Naruto',
      originalLanguage: 'ja', genreIds: [16],
      seasons: [{ season_number: 1, episode_count: 52 }, { season_number: 2, episode_count: 52 }],
    };
    const tracks = await findSubtitles(naruto, { season: 2, number: 53 }, AbortSignal.timeout(5000));
    // Resolves S2E53 -> S1E53 (not S1E105) and keeps both Bright67 extra English ASS and missing Spanish track
    assert.equal(tracks.length, 3);
    const assTrack = tracks.find(t => t.url.includes('format=ass'));
    assert.ok(assTrack);
    assert.ok(tracks.some(t => t.language === 'Spanish'));

    const cues = await loadSubtitle(assTrack, AbortSignal.timeout(5000));
    assert.equal(cues.length, 1);
    assert.equal(cues[0].text, 'Hello, world!\nSecond line');
    assert.equal(cues[0].pos?.isSign, true);

    assert.equal(isSparseSubtitleTrack([{ start: 30, end: 35, text: 'OP' }], 1400), true);
    assert.equal(isSparseSubtitleTrack(Array.from({ length: 30 }, (_, i) => ({ start: i * 40, end: i * 40 + 3, text: 'Line' })), 1400), false);
    assert.equal(isSparseSubtitleTrack([{ start: 30, end: 35, text: 'Short' }], 300), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
