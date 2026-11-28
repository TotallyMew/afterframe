import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverParams } from '@afterframe/shared/discover';

test('upcoming premieres cross year boundaries, use first premiere dates, and do not require votes', context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-20T23:30:00Z') });
  for (const type of ['movie', 'tv']) {
    const date = type === 'movie' ? 'primary_release_date' : 'first_air_date';
    const params = discoverParams(type, { sort: 'top', category: 'Drama' }, 'upcoming');
    assert.equal(params[`${date}.gte`], '2026-12-21');
    assert.equal(params[`${date}.lte`], '2027-01-19');
    assert.equal(params.sort_by, 'popularity.desc');
    assert.equal(params['vote_count.gte'], undefined);
    assert.ok(params.with_genres);
    assert.equal(params['air_date.gte'], undefined);
  }
});

test('recent premieres retain the 60-day discovery window and exclude future dates', context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-28T12:00:00Z') });
  const params = discoverParams('tv', { sort: 'newest' }, 'new');
  assert.equal(params['first_air_date.gte'], '2026-09-29');
  assert.equal(params['first_air_date.lte'], '2026-11-28');
  assert.equal(params.sort_by, 'first_air_date.desc');
  assert.equal(params['vote_count.gte'], '5');
});
