import type * as mediasoup from 'mediasoup';

type CodecParams = { 'profile-id'?: unknown; 'packetization-mode'?: unknown; 'profile-level-id'?: unknown };
type CodecShape = { kind?: unknown; mimeType: string; clockRate?: number; parameters?: CodecParams };

export const FALLBACK_VIDEO_CODECS: readonly string[] = ['video/VP8'];
const isVideoMime = (mime: string) => /^video\/(?!rtx$|red$|ulpfec$)/i.test(mime);
const isObj = (v: unknown): v is object => !!v && typeof v === 'object';
const isParams = (v: unknown): v is CodecParams => isObj(v);
const numParam = (p: CodecParams | undefined, k: 'profile-id' | 'packetization-mode') =>
  typeof p?.[k] === 'string' || typeof p?.[k] === 'number' ? Number(p[k]) : 0;
const pli = (p: CodecParams | undefined) => (p && p['profile-level-id'] !== undefined ? p['profile-level-id'] : '42e01f');
export const hasRtpCodecs = (v: unknown): v is { codecs: unknown[] } => isObj(v) && 'codecs' in v && Array.isArray(v.codecs);

function asCodec(v: unknown): CodecShape | undefined {
  if (!isObj(v) || !('mimeType' in v) || typeof v.mimeType !== 'string' || !isVideoMime(v.mimeType)) return undefined;
  if (('kind' in v && v.kind !== undefined && v.kind !== 'video') || ('clockRate' in v && v.clockRate !== undefined && typeof v.clockRate !== 'number')) return undefined;
  return { mimeType: v.mimeType, clockRate: 'clockRate' in v && typeof v.clockRate === 'number' ? v.clockRate : undefined, parameters: 'parameters' in v && isParams(v.parameters) ? v.parameters : undefined };
}

function h264Profile(v: unknown): [number, number] | undefined {
  if (typeof v !== 'string' || !/^[0-9a-fA-F]{6}$/.test(v)) return undefined;
  return [Number.parseInt(v.slice(0, 2), 16), Number.parseInt(v.slice(2, 4), 16)];
}
const isCbp = ([idc, iop]: [number, number]) =>
  (idc === 0x42 && (iop & 0x4f) === 0x40) || (idc === 0x4d && (iop & 0x8f) === 0x80) || (idc === 0x58 && (iop & 0xcf) === 0xc0);

function codecMatches(rc: CodecShape, cc: CodecShape): boolean {
  const mime = rc.mimeType.toLowerCase();
  if (cc.mimeType.toLowerCase() !== mime || (cc.clockRate ?? 90000) !== (rc.clockRate ?? 90000)) return false;
  if (mime === 'video/vp9') return numParam(rc.parameters, 'profile-id') === numParam(cc.parameters, 'profile-id');
  if (mime !== 'video/h264') return true;
  if (numParam(rc.parameters, 'packetization-mode') !== numParam(cc.parameters, 'packetization-mode')) return false;
  const rProf = h264Profile(pli(rc.parameters));
  const cProf = h264Profile(pli(cc.parameters));
  return !!rProf && !!cProf && (isCbp(rProf) ? isCbp(cProf) : rProf[0] === cProf[0] && rProf[1] === cProf[1]);
}

export const routerVideoCodecs = (caps: mediasoup.types.RtpCapabilities): string[] =>
  [...new Set((caps.codecs ?? []).filter(c => c.kind === 'video' && isVideoMime(c.mimeType)).map(c => c.mimeType))];

export function supportedVideoCodecs(routerCaps: mediasoup.types.RtpCapabilities, clientCaps: unknown): Set<string> | undefined {
  if (!hasRtpCodecs(clientCaps)) return new Set();
  const clientCodecs = clientCaps.codecs.map(asCodec).filter((c): c is CodecShape => c !== undefined);
  if (clientCodecs.length === 0) return undefined;
  return new Set((routerCaps.codecs ?? []).filter(rc => rc.kind === 'video' && isVideoMime(rc.mimeType) && clientCodecs.some(cc => codecMatches(rc, cc))).map(rc => rc.mimeType));
}

export function fallbackVideoCodecs(routerVideo: readonly string[]): string[] {
  return routerVideo.includes('video/VP8') ? ['video/VP8'] : routerVideo.slice(0, 1);
}

export function intersectRoomVideoCodecs(routerVideo: readonly string[], participants: Iterable<ReadonlySet<string> | undefined>): string[] {
  let current = [...routerVideo];
  for (const set of participants) if (set) current = current.filter(c => set.has(c));
  return current.length > 0 ? current : fallbackVideoCodecs(routerVideo);
}
export const sameCodecList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((c, i) => c === b[i]);
