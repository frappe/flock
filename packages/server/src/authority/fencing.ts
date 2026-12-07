export type Binding = { project: string; session: string; generation: string; launch: string; placements: string[]; relays: string[] };
export type FenceReceipt = { binding: Binding; nonce: string; retired: boolean; restartDenied: boolean; networkDenied: boolean; covered: string[] };
export interface FenceAdapter {
  retire(binding: Binding, nonce: string): Promise<FenceReceipt | undefined>;
}
export async function requireFence(adapter: FenceAdapter, binding: Binding, nonce: string) {
  const r = await adapter.retire(binding,nonce);
  if (!r || JSON.stringify(r.binding) !== JSON.stringify(binding) || r.nonce !== nonce || !r.retired || !r.restartDenied || !r.networkDenied || [...binding.placements,...binding.relays].some(p => !r.covered.includes(p))) throw new Error('fence_required');
  return r;
}
export class FakeFence implements FenceAdapter {
  retired = new Set<string>();
  constructor(public partitioned = true) {}
  async retire(binding: Binding, nonce: string) {
    if (this.partitioned) return undefined;
    this.retired.add(binding.launch);
    return {binding,nonce,retired:true,restartDenied:true,networkDenied:true,covered:[...binding.placements,...binding.relays]};
  }
  canStart(launch: string) { return !this.retired.has(launch); }
}
