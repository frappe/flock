import type {TestContext} from 'node:test';

export function twiceAtOnce<T>(t: TestContext, invoke: () => T): [T, T] {
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  try {
    return [invoke(), invoke()];
  } finally {
    clock.mock.restore();
  }
}
