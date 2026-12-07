// In-memory login rate limiter. Blocks a key (ip|email) after too many recent
// FAILED attempts within a sliding window; cleared on a successful login.
//
// NOTE: state is per-process. The livechat pm2 app runs a single instance, so
// this is effective as-is. If the server is ever scaled to multiple instances,
// move this to the shared Redis cache so the limit is global.

function createFailureLimiter(maxFails: number, windowMs: number) {
  const buckets = new Map<string, number[]>();
  const prune = (arr: number[], now: number): number[] => arr.filter((t) => now - t < windowMs);

  return {
    /** True if the key is still under the failure cap (i.e. allowed to try). */
    allow(key: string): boolean {
      const now = Date.now();
      const arr = prune(buckets.get(key) ?? [], now);
      buckets.set(key, arr);
      return arr.length < maxFails;
    },
    /** Record one failed attempt for the key. */
    fail(key: string): void {
      const now = Date.now();
      const arr = prune(buckets.get(key) ?? [], now);
      arr.push(now);
      buckets.set(key, arr);
      // Bound memory: occasionally drop keys whose window has fully expired.
      if (buckets.size > 10_000) {
        for (const [k, v] of buckets) {
          if (prune(v, now).length === 0) buckets.delete(k);
        }
      }
    },
    /** Clear the key (call on a successful login). */
    reset(key: string): void {
      buckets.delete(key);
    },
  };
}

// Max 8 failed attempts per (ip|email) within 15 minutes.
export const loginRateLimit = createFailureLimiter(8, 15 * 60 * 1000);
