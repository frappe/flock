export type MeteringSample = {
  project: string;
  source_id: string;
  boot_id: string;
  execution_generation: string;
  leg_type: string;
  connection?: string;
  jti?: string;
  exp?: number;
  window_start?: string;
  window_end?: string;
  cumulative?: string;
  sequence?: string;
  waived?: boolean;
  reason?: string;
  observations?: string[];
  checkpoint_start?: string;
};

export type MeteringCheckpoint = MeteringSample & {
  sequence: string;
};

export type FlushBatchResult = {
  results: {accepted: boolean}[];
  error?: {code: string};
};

export type FlushBatchSender = (checkpoints: MeteringCheckpoint[]) => Promise<FlushBatchResult>;

export type NextBatch = {
  ids: number[];
  checkpoints: MeteringCheckpoint[];
};

export type RetirementCursor = {
  identity: string;
  sequence: string;
};

export async function runFlushBatch(
  nextBatch: () => NextBatch | null | Promise<NextBatch | null>,
  ackBatch: (ids: number[], accepted: number, requestMs: number, errorCode?: string) => void | Promise<void>,
  send: FlushBatchSender,
  keepGoing: () => boolean,
  onDone?: () => void,
) {
  let keep = false;
  while ((keep = keepGoing())) {
    const next = await nextBatch();
    if (!next) break;
    const { ids, checkpoints } = next;
    const started = performance.now();
    const result = await send(checkpoints);
    const requestMs = performance.now() - started;
    if (!Array.isArray(result.results) || result.results.length > ids.length || result.results.some(r => r.accepted !== true)) {
      throw Error('usage_not_accepted');
    }
    await ackBatch(ids, result.results.length, requestMs, result.error?.code);
    if (result.error) throw Error(result.error.code);
    if (result.results.length !== ids.length) throw Error('usage_not_accepted');
  }
  if (keep) onDone?.();
}

export async function runRetire(
  getCandidates: () => RetirementCursor[] | Promise<RetirementCursor[]>,
  commit: (candidates: RetirementCursor[], retired: RetirementCursor[]) => void | Promise<void>,
  confirm: (sources: RetirementCursor[]) => Promise<{ retired: RetirementCursor[] }>,
) {
  const candidates = await getCandidates();
  if (!candidates.length) return;
  const result = await confirm(candidates);
  if (!Array.isArray(result.retired)) throw Error('invalid_retirement_receipt');
  await commit(candidates, result.retired);
}
