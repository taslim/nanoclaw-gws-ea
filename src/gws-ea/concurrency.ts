import { mapConcurrent } from '../concurrency.js';

/** Preserve input order and drain the bounded batch before propagating its first error. */
export async function mapConcurrentOrThrow<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = await mapConcurrent(items, limit, fn);
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}
