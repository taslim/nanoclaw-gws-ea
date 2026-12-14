import { describe, expect, it } from 'vitest';
import { mapConcurrentOrThrow } from './concurrency.js';

describe('mapConcurrentOrThrow', () => {
  it('returns in input order or propagates the first input failure after draining all reads', async () => {
    expect(await mapConcurrentOrThrow([2, 1], 2, async (n) => n * 2)).toEqual([4, 2]);
    const completed: number[] = [];
    await expect(
      mapConcurrentOrThrow([1, 2, 3], 2, async (n) => {
        if (n !== 2) await new Promise((resolve) => setTimeout(resolve, 0));
        completed.push(n);
        if (n < 3) throw new Error('failure ' + n);
        return n;
      }),
    ).rejects.toThrow('failure 1');
    expect(completed.sort()).toEqual([1, 2, 3]);
  });
});
