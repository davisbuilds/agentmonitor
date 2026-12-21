// WHY: A same-size rewrite in the timestamp tick of a cached read leaves size and mtime unchanged.
// Ticks are 1-10 ms on Linux and up to 2 s on FAT, so a stat key is trusted only once its mtime
// predates the observation by more than that.
const SETTLED_NS = 2_000_000_000n;

/** True when a file stat'ed at `observedAtMs` (captured before the stat) can be cached by its stat key. */
export function mtimeSettled(mtimeNs: bigint, observedAtMs: number): boolean {
  return BigInt(observedAtMs) * 1_000_000n - mtimeNs > SETTLED_NS;
}
