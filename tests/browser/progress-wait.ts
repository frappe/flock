export const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

// Poll until `advanced` sees real counter progression, then return that sample.
// Adds no latency on the happy path; the 4s ceiling still fails a real stall
// without failing a genuinely progressing path on a loaded shard.
export async function pollAdvanced<T>(
  read: () => Promise<T>, advanced: (current: T) => boolean,
  {timeoutMs = 4000, intervalMs = 100, label = 'media'}: {timeoutMs?: number; intervalMs?: number; label?: string} = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let current = await read();
  while (!advanced(current)) {
    if (Date.now() >= deadline) throw new Error(`${label} did not advance within ${timeoutMs}ms`);
    await delay(intervalMs);
    current = await read();
  }
  return current;
}

// Advance from a known `before` snapshot; the returned sample is the first one
// that progressed, so the caller's own assertions still run exactly once.
export async function advancedFrom<T>(
  before: T, read: () => Promise<T>, advanced: (before: T, after: T) => boolean,
  options?: {timeoutMs?: number; intervalMs?: number; label?: string},
): Promise<T> {
  return pollAdvanced(read, current => advanced(before, current), options);
}
