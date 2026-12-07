import type {RawData} from 'ws';

function rawDataToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

export function decodeRawData(raw: RawData): string {
  return rawDataToBuffer(raw).toString('utf8');
}
