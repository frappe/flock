export type MediaStatRow = {type?: unknown; packetCount?: unknown; byteCount?: unknown; score?: unknown};
type MediaStatSummary = {type: unknown; packetsReceived: unknown; bytesReceived: unknown; score: unknown};
type StatProducer = {getStats(): Promise<MediaStatRow[]>};
type CacheEntry = {native?: Promise<MediaStatSummary[]>; value?: MediaStatSummary[]; expiresAt: number};

const summarize = (stats: MediaStatRow[]): MediaStatSummary[] =>
  stats.map(s => ({type: s.type, packetsReceived: s.packetCount, bytesReceived: s.byteCount, score: s.score}));

function raceTimeout(work: Promise<MediaStatSummary[]>, timeoutMs: number): Promise<MediaStatSummary[]> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.catch(() => []),
    new Promise<MediaStatSummary[]>(resolve => { timer = setTimeout(() => resolve([]), timeoutMs).unref(); }),
  ]).finally(() => clearTimeout(timer));
}

export function createProducerStatsCache(ttlMs = 250, timeoutMs = 1500, now = () => performance.now()) {
  const entries = new WeakMap<StatProducer, CacheEntry>();
  const readUncached = (media: StatProducer): Promise<MediaStatSummary[]> => {
    let raw: Promise<MediaStatRow[]>;
    try { raw = media.getStats(); } catch { return Promise.resolve([]); }
    return raceTimeout(raw.then(summarize), timeoutMs);
  };
  const read = (producer: StatProducer, cached: boolean): Promise<MediaStatSummary[]> => {
    if (!cached) return readUncached(producer);
    let entry = entries.get(producer);
    if (entry?.native) return raceTimeout(entry.native, timeoutMs);
    if (entry?.value && entry.expiresAt > now()) return Promise.resolve(entry.value);
    if (!entry) entries.set(producer, entry = {expiresAt: 0});
    const target = entry;
    let raw: Promise<MediaStatRow[]>;
    try { raw = producer.getStats(); }
    catch { target.value = undefined; target.expiresAt = 0; return Promise.resolve([]); }
    const native = raw.then(summarize).then(
      result => {
        if (target.native === native) target.native = undefined;
        target.value = result.length ? result : undefined;
        target.expiresAt = result.length ? now() + ttlMs : 0;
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
    return raceTimeout(native, timeoutMs);
  };
  return {read, readUncached};
}
