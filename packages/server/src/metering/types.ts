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
