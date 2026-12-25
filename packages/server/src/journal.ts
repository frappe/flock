import { fstatSync } from 'node:fs';
import { format } from 'node:util';

const priorities = {error: 3, warn: 4, info: 6, log: 6} as const;
type Method = keyof typeof priorities;
type Output = Record<Method, (...args: unknown[]) => void>;

export function writesToJournal(stream = process.env.JOURNAL_STREAM, fd = 2) {
  if (!stream) return false;
  const {dev, ino} = fstatSync(fd);
  return stream === `${dev}:${ino}`;
}

export function tagJournalPriorities(output: Output = console) {
  for (const method of ['error', 'warn', 'info', 'log'] as const) {
    const write = output[method].bind(output);
    output[method] = (...args) => write(format(...args).replace(/^/gm, `<${priorities[method]}>`));
  }
}
