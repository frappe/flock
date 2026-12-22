type Waiter = {deadline: number; resolve: (accepted: boolean) => void};

export class AdmissionPacer {
  private last = -Infinity;
  private readonly waiting: Waiter[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  delayed = 0;
  expired = 0;

  constructor(private readonly rate: number, private readonly overloaded: () => boolean) {
    if (!Number.isSafeInteger(rate) || rate < 0 || rate > 1000)
      throw new RangeError('FLOCK_ADMISSION_PER_SECOND must be an integer from 0 to 1000');
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const waiter of this.waiting.splice(0)) waiter.resolve(false);
  }

  private spacing() {
    return (this.overloaded() ? 2000 : 1000) / this.rate;
  }

  enter(deadline: number, signal?: AbortSignal): Promise<boolean> {
    if (this.closed || signal?.aborted) return Promise.resolve(false);
    if (!this.rate) return Promise.resolve(true);
    const now = performance.now();
    const spacing = this.spacing();
    const earliest = Math.max(now, this.last + spacing) + this.waiting.length * spacing;
    if (earliest >= deadline) {
      this.expired++;
      return Promise.resolve(false);
    }
    return new Promise(resolve => {
      const cancel = () => {
        const index = this.waiting.indexOf(waiter);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        waiter.resolve(false);
        if (!this.waiting.length) {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
      };
      const waiter: Waiter = {deadline, resolve: accepted => {
        signal?.removeEventListener('abort', cancel);
        resolve(accepted);
      }};
      signal?.addEventListener('abort', cancel);
      this.waiting.push(waiter);
      if (!this.timer) this.drain();
      if (this.timer) this.delayed++;
    });
  }

  private drain() {
    this.timer = undefined;
    while (this.waiting.length) {
      const head = this.waiting[0];
      const now = performance.now();
      const due = this.last + this.spacing();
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
