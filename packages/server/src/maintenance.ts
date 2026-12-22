import type { MeteringSample } from './metering/types.js';
import type { openStore } from './store.js';

type Store = Pick<ReturnType<typeof openStore>, 'call'>;
type Metrics = Record<string, number>;

const TRANSCRIPTION_FAMILIES = [
  ['queued_jobs', 'flock_transcription_queued_jobs', 'gauge'],
  ['healthy_workers', 'flock_transcription_healthy_workers', 'gauge'],
  ['active_jobs', 'flock_transcription_active_jobs', 'gauge'],
  ['failures', 'flock_transcription_failures_total', 'counter'],
] as const;
const RECORDING_FAMILIES = [
  ['active', 'flock_recording_active', 'gauge'],
  ['healthy_workers', 'flock_recording_healthy_workers', 'gauge'],
  ['failed', 'flock_recording_failed_total', 'counter'],
  ['quarantined', 'flock_recording_gc_quarantined', 'gauge'],
  ['gc_error_rows', 'flock_recording_gc_error_rows', 'gauge'],
] as const;

const format = (families: ReadonlyArray<readonly [string, string, string]>, metrics: Metrics | undefined) =>
  metrics ? families.flatMap(([key, name, type]) => [`# TYPE ${name} ${type}`, `${name} ${Number(metrics[key] ?? 0)}`]) : [];

export function startMaintenance(store: Store, meter: (sample: MeteringSample) => Promise<unknown>) {
  let transcription: Metrics | undefined, recording: Metrics | undefined, flight: Promise<void> | undefined;
  const deliverUsage = async (kind: 'transcription' | 'recording') => {
    const rows = await store.call<MeteringSample[]>(`${kind}-usage`, {});
    for (const row of rows) await meter(row);
    if (rows.length) await store.call(`${kind}-usage-ack`, { sources: rows.map(row => row.source_id) });
  };
  const run = async () => {
    await store.call('transcription-maintain', {});
    await deliverUsage('transcription');
    transcription = await store.call('transcription-metrics', {});
    recording = await store.call('recording-maintain', {});
    await deliverUsage('recording');
  };
  const timer = setInterval(() => {
    flight ??= run().catch(() => {}).finally(() => { flight = undefined; });
  }, 5000).unref();
  return {
    metrics: () => ({ transcription, recording }),
    lines: () => [...format(TRANSCRIPTION_FAMILIES, transcription), ...format(RECORDING_FAMILIES, recording)],
    async stop() {
      clearInterval(timer);
      await flight;
    },
  };
}
