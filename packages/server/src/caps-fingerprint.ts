import type {types} from 'mediasoup';

const fingerprints = new WeakMap<object, string>();

export function fingerprintText(text: string): string {
  let left = 0xdeadbeef, right = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    left = Math.imul(left ^ code, 2654435761);
    right = Math.imul(right ^ code, 1597334677);
  }
  left = Math.imul(left ^ (left >>> 16), 2246822507) ^ Math.imul(right ^ (right >>> 13), 3266489909);
  right = Math.imul(right ^ (right >>> 16), 2246822507) ^ Math.imul(left ^ (left >>> 13), 3266489909);
  return `${text.length}-${(right >>> 0).toString(36)}-${(left >>> 0).toString(36)}`;
}

export function capabilitiesUnlessKnown(capabilities: types.RtpCapabilities, known: unknown): types.RtpCapabilities | undefined {
  let fingerprint = fingerprints.get(capabilities);
  if (!fingerprint) fingerprints.set(capabilities, fingerprint = fingerprintText(JSON.stringify(capabilities)));
  return known === fingerprint ? undefined : capabilities;
}
