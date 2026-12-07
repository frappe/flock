export const SHARED_STAGE_SIZE = 16;
export type SharedStageSnapshot = {
  active: boolean;
  version: number;
  epoch: number;
  members: string[];
  spotlight: string | null;
};
export class SharedStage {
  version = 0;
  epoch = 0;
  private slots: (string | null)[];
  private lastDesired: string[] = [];
  constructor(private readonly size = SHARED_STAGE_SIZE) {
    if (!Number.isSafeInteger(size) || size < 1 || size > 49)
      throw new Error("Shared stage size must be an integer from 1 to 49");
    this.slots = Array(size).fill(null);
  }
  members(): string[] {
    return this.slots.filter((id): id is string => id !== null);
  }
  update(desired: string[], lead?: string | null): boolean {
    const want = [...new Set(desired.filter((id) => typeof id === "string"))].slice(0, this.size);
    if (want.join("\0") !== this.lastDesired.join("\0")) {
      this.epoch++;
      this.lastDesired = want;
    }
    const keep = new Set(want);
    let next = this.slots.map((id) => (id !== null && keep.has(id) ? id : null));
    const placed = new Set(next.filter((id): id is string => id !== null));
    for (const id of want) {
      if (placed.has(id)) continue;
      const at = next.indexOf(null);
      if (at < 0) break;
      next[at] = id;
      placed.add(id);
    }
    if (lead && want.includes(lead)) {
      const compact = next.filter((id): id is string => id !== null && id !== lead);
      compact.unshift(lead);
      const rotated: (string | null)[] = compact.slice(0, this.size);
      while (rotated.length < this.size) rotated.push(null);
      next = rotated;
    }
    if (next.join("\0") !== this.slots.join("\0")) {
      this.slots = next;
      this.version++;
      return true;
    }
    return false;
  }
}
