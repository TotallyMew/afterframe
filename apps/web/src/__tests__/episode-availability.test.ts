import { afterEach, expect, it, vi } from 'vitest';
import { isAired } from '../catalog';

afterEach(() => vi.useRealTimers());

it('requires a known air date before treating an episode as aired', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
  expect(isAired({})).toBe(false);
  expect(isAired({ air_date: '' })).toBe(false);
  expect(isAired({ air_date: '2027-03-03' })).toBe(false);
  expect(isAired({ air_date: '2026-12-07' })).toBe(true);
  expect(isAired({ air_date: '2020-01-01' })).toBe(true);
});
