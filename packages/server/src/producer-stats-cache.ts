export type MediaStatRow = {
  type?: unknown;
  packetCount?: unknown;
  byteCount?: unknown;
  score?: unknown;
};

export type MediaStatSummary = {
  type: unknown;
  packetsReceived: unknown;
  bytesReceived: unknown;
  score: unknown;
};

type StatProducer = {
  getStats(): Promise<MediaStatRow[]>;
};

type CacheEntry = {
  native?: Promise<MediaStatSummary[]>;
  value?: MediaStatSummary[];
  expiresAt: number;
};

function summarize(stats: MediaStatRow[]): MediaStatSummary[] {
  return stats.map(s => ({
    type: s.type,
    packetsReceived: s.packetCount,
    bytesReceived: s.byteCount,
    score: s.score,
  }));
}

function withFallbackTimeout(work: Promise<MediaStatSummary[]>, timeoutMs: number): Promise<MediaStatSummary[]> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.catch(() => []),
    new Promise<MediaStatSummary[]>(resolve => {
      timer = setTimeout(() => resolve([]), timeoutMs).unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createProducerStatsCache(
  ttlMs = 250,
  timeoutMs = 1500,
  now: () => number = () => performance.now(),
) {
  const entries = new WeakMap<StatProducer, CacheEntry>();

  const readUncached = (media: StatProducer): Promise<MediaStatSummary[]> => {
    let raw: Promise<MediaStatRow[]>;
    try {
      raw = media.getStats();
    } catch {
      return Promise.resolve([]);
    }
    return withFallbackTimeout(raw.then(summarize), timeoutMs);
  };

  const read = (producer: StatProducer, cached: boolean): Promise<MediaStatSummary[]> => {
    if (!cached) return readUncached(producer);
    const currentNow = now();
    let entry = entries.get(producer);
    if (entry?.native) return withFallbackTimeout(entry.native, timeoutMs);
    if (entry?.value && entry.expiresAt > currentNow) return Promise.resolve(entry.value);
    if (!entry) {
      entry = { expiresAt: 0 };
      entries.set(producer, entry);
    }
    const target = entry;
    let raw: Promise<MediaStatRow[]>;
    try {
      raw = producer.getStats();
    } catch {
      target.value = undefined;
      target.expiresAt = 0;
      return Promise.resolve([]);
    }
    const native = raw.then(summarize).then(
      result => {
        if (target.native === native) target.native = undefined;
        if (result.length > 0) {
          target.value = result;
          target.expiresAt = now() + ttlMs;
        } else {
          target.value = undefined;
          target.expiresAt = 0;
        }
        return result;
      },
      () => {
        if (target.native === native) target.native = undefined;
        target.value = undefined;
        target.expiresAt = 0;
        return [];
      },
    );
    target.native = native;
    return withFallbackTimeout(native, timeoutMs);
  };

  return { read, readUncached };
}
