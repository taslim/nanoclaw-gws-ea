import { expect, it } from 'vitest';
import { elapsedWords } from './elapsed.js';

it.each([
  [20_000, 'under a minute ago'],
  [60_000, '1 minute ago'],
  [45 * 60_000, '45 minutes ago'],
  [60 * 60_000, 'about an hour ago'],
  [28 * 3_600_000, 'about 28 hours ago'],
  [48 * 3_600_000, 'about 2 days ago'],
  [899 * 3_600_000, 'about 37 days ago'],
])('says %i ms as "%s"', (elapsed, words) => {
  const now = new Date('2026-12-03T15:48:00.000Z');
  expect(elapsedWords(new Date(now.getTime() - elapsed).toISOString(), now)).toBe(words);
});
