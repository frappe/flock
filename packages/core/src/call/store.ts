export type Writable<T> = { -readonly [K in keyof T]: T[K] };

function report(error: unknown): void {
  queueMicrotask(() => { throw error; });
}

export class Store {
  private readonly listeners = new Set<() => void>();
  private scheduled = false;

  constructor(private readonly settle: () => void) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    const entry = () => listener();
    this.listeners.add(entry);
    return () => { this.listeners.delete(entry); };
  };

  touch(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.settle();
      for (const listener of this.listeners) {
        try { listener(); }
        catch (error) { report(error); }
      }
    });
  }
}

export class Emitter<Events> {
  private readonly listeners: { [E in keyof Events]?: Set<(payload: Events[E]) => void> } = {};

  readonly on = <E extends keyof Events>(event: E, listener: (payload: Events[E]) => void): (() => void) => {
    const entry = (payload: Events[E]) => listener(payload);
    const group = this.listeners[event] ??= new Set<(payload: Events[E]) => void>();
    group.add(entry);
    return () => { group.delete(entry); };
  };

  emit<E extends keyof Events>(event: E, payload: Events[E]): void {
    for (const listener of this.listeners[event] ?? []) {
      try { listener(payload); }
      catch (error) { report(error); }
    }
  }
}

export function memo<Deps extends readonly unknown[], Result>(compute: (...deps: Deps) => Result): (...deps: Deps) => Result {
  let last: { deps: Deps; result: Result } | undefined;
  return (...deps) => {
    if (last && last.deps.every((value, index) => Object.is(value, deps[index]))) return last.result;
    const result = compute(...deps);
    last = { deps, result };
    return result;
  };
}

export function sameShape<T extends object>(a: T, b: T): boolean {
  const left = Object.entries(a), right = new Map<string, unknown>(Object.entries(b));
  return left.length === right.size && left.every(([key, value]) => right.has(key) && Object.is(value, right.get(key)));
}

export function sameList<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}
