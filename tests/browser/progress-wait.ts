export const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Poll a genuine media observation until `advanced` sees real counter
 * progression, then return immediately. Unlike a fixed sleep this adds no
 * latency when media is already moving, and it never retries the assertion the
 * caller makes about the returned snapshot. */
export async function pollAdvanced<T>(
  read: () => Promise<T>,
  advanced: (current: T) => boolean,
  // Healthy media advances on the first sample. A generous ceiling keeps a
  // loaded shard from failing a genuinely progressing path while still
  // failing a real stall; it adds no latency on the happy path.
  {timeoutMs = 4000, intervalMs = 100, label = 'media'}: {
    timeoutMs?: number;
    intervalMs?: number;
    label?: string;
  } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let current = await read();
  while (!advanced(current)) {
    if (Date.now() >= deadline)
      throw new Error(`${label} did not advance within ${timeoutMs}ms`);
    await delay(intervalMs);
    current = await read();
  }
  return current;
}

/** Advance a sample from a known `before` snapshot. The returned `after` is the
 * first observation that actually progressed, so the caller's normal
 * identity/progression assertions still run exactly once. */
export async function advancedFrom<T>(
  before: T,
  read: () => Promise<T>,
  advanced: (before: T, after: T) => boolean,
  options?: {timeoutMs?: number; intervalMs?: number; label?: string},
): Promise<T> {
  return pollAdvanced(read, current => advanced(before, current), options);
}
