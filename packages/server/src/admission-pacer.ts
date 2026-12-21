type Waiter = {deadline: number; resolve: (accepted: boolean) => void};

export class AdmissionPacer {
  private last = -Infinity;
  private readonly waiting: Waiter[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  delayed = 0;
  expired = 0;

  constructor(private readonly rate: number, private readonly overloaded: () => boolean) {
    if (!Number.isSafeInteger(rate) || rate < 0 || rate > 1000)
      throw new RangeError('FLOCK_ADMISSION_PER_SECOND must be an integer from 0 to 1000');
  }

  enter(deadline: number): Promise<boolean> {
    if (!this.rate) return Promise.resolve(true);
    const now = performance.now();
    const earliest = Math.max(now, this.last + 1000 / this.rate) + this.waiting.length * 1000 / this.rate;
    if (earliest >= deadline) {
      this.expired++;
      return Promise.resolve(false);
    }
    return new Promise(resolve => {
      this.waiting.push({deadline, resolve});
      if (!this.timer) this.drain();
      if (this.timer) this.delayed++;
    });
  }

  private drain() {
    this.timer = undefined;
    while (this.waiting.length) {
      const head = this.waiting[0];
      const now = performance.now();
      const due = this.last + (this.overloaded() ? 2000 : 1000) / this.rate;
      if (now >= head.deadline || due >= head.deadline) {
        this.expired++;
        this.waiting.shift();
        head.resolve(false);
      } else if (due > now) {
        this.timer = setTimeout(() => this.drain(), Math.ceil(due - now));
        return;
      } else {
        this.waiting.shift();
        this.last = now;
        head.resolve(true);
      }
    }
  }
}
