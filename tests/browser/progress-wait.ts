export const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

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

export async function advancedFrom<T>(
  before: T, read: () => Promise<T>, advanced: (before: T, after: T) => boolean,
  options?: {timeoutMs?: number; intervalMs?: number; label?: string},
): Promise<T> {
  return pollAdvanced(read, current => advanced(before, current), options);
}
