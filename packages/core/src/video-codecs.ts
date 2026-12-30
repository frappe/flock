import type {types} from 'mediasoup-client';
export type VideoCodecPreference = 'auto' | 'vp9' | 'av1' | 'h264' | 'vp8';
export const VIDEO_CODEC_PREFERENCES: readonly VideoCodecPreference[] = ['auto', 'vp9', 'av1', 'h264', 'vp8'];
type VideoPublishPlan = {codec?: types.RtpCodecCapability; mimeType: string; encodings: types.RtpEncodingParameters[]};
type SvcEncoding = RTCRtpEncodingParameters & {scalabilityMode?: string};
const AUX_VIDEO_CODEC = /^video\/(rtx|red|ulpfec)$/i;
const SVC_VIDEO_CODEC = /^video\/(vp9|av1)$/i;
const PREFERENCE_MIME: Record<Exclude<VideoCodecPreference, 'auto'>, string> = {vp9: 'video/VP9', av1: 'video/AV1', h264: 'video/H264', vp8: 'video/VP8'};
const SVC_TARGETS = [
  {scalabilityMode: 'L1T3', scaleResolutionDownBy: 4, maxBitrate: 120_000},
  {scalabilityMode: 'L2T3_KEY', scaleResolutionDownBy: 2, maxBitrate: 400_000},
  {scalabilityMode: 'L3T3_KEY', scaleResolutionDownBy: 1, maxBitrate: 1_500_000},
] as const;
type BrandedNavigator = Navigator & {userAgentData?: {brands?: readonly {brand: string}[]}};
export function isChromium(): boolean {
  if (typeof navigator === 'undefined') return false;
  const browser: BrandedNavigator = navigator;
  return browser.userAgentData?.brands?.some(({brand}) => brand === 'Chromium') ?? false;
}
function findSendCodec(sendCaps: types.RtpCapabilities | undefined, mimeType: string): types.RtpCodecCapability | undefined {
  const target = mimeType.toLowerCase();
  if (AUX_VIDEO_CODEC.test(target)) return undefined;
  return sendCaps?.codecs?.find(c => c.kind === 'video' && c.mimeType.toLowerCase() === target
    && (target !== 'video/vp9' || c.parameters?.['profile-id'] === undefined || Number(c.parameters['profile-id']) === 0)
    && (target !== 'video/h264' || Number(c.parameters?.['packetization-mode']) === 1));
}
export function selectVideoPublishPlan(input: {
  source: 'camera' | 'screen'; preference: VideoCodecPreference; roomVideoCodecs?: readonly string[];
  sendCaps?: types.RtpCapabilities; handlerName?: string; screenSimulcast?: boolean; transformed?: boolean; av1Screen?: boolean;
}): VideoPublishPlan {
  const chromium = input.handlerName !== 'Firefox120' && input.handlerName !== 'Safari12';
  const allowed = new Set((input.roomVideoCodecs ?? ['video/VP8']).map(m => m.toLowerCase()));
  const candidates = input.preference !== 'auto'
    ? (input.preference === 'vp8' ? ['video/VP8'] : [PREFERENCE_MIME[input.preference], 'video/VP8'])
    : input.source === 'screen'
      ? (input.screenSimulcast && !chromium ? ['video/VP8', 'video/H264', 'video/VP9'] : [...(input.av1Screen && !input.screenSimulcast && !input.transformed ? ['video/AV1'] : []), 'video/VP9', 'video/H264', 'video/VP8'])
      : input.handlerName === 'Firefox120' ? ['video/VP8'] : input.handlerName === 'Safari12' ? ['video/H264', 'video/VP8'] : ['video/VP9', 'video/VP8'];
  const pick = (list: readonly string[]) => {
    for (const c of list) {
      if (AUX_VIDEO_CODEC.test(c) || !allowed.has(c.toLowerCase())) continue;
      if (!input.sendCaps) return {chosen: c, codec: undefined};
      const cap = findSendCodec(input.sendCaps, c);
      if (cap) return {chosen: c, codec: cap};
    }
    return undefined;
  };
  const safeFallback = input.roomVideoCodecs?.filter(c => {
    const low = c.toLowerCase();
    if (input.transformed && chromium && (low === 'video/h264' || low === 'video/av1')) return false;
    return true;
  });
  const picked = pick(candidates) ?? (input.preference === 'auto' && safeFallback ? pick(safeFallback) : undefined);
  const chosen = picked?.chosen ?? 'video/VP8';
  const codec = picked?.codec ?? (input.sendCaps ? findSendCodec(input.sendCaps, chosen) : undefined);
  const svcLayer = (mode: string): Partial<types.RtpEncodingParameters> => (chromium ? {scalabilityMode: mode} : {});
  const encodings: types.RtpEncodingParameters[] = SVC_VIDEO_CODEC.test(chosen)
    ? [{maxBitrate: input.source === 'camera' ? 1_500_000 : 4_000_000, ...svcLayer(input.source === 'camera' ? 'L3T3_KEY' : input.screenSimulcast ? 'L2T2_KEY' : chosen === 'video/AV1' ? 'L1T1' : 'L1T3')}]
    : input.source === 'camera'
      ? [{scaleResolutionDownBy: 4, maxBitrate: 80_000, maxFramerate: 15, ...svcLayer('L1T3')}, {scaleResolutionDownBy: 2, maxBitrate: 500_000, maxFramerate: 30, ...svcLayer('L1T3')}, {scaleResolutionDownBy: 1, maxBitrate: 1_800_000, maxFramerate: 30, ...svcLayer('L1T3')}]
      : input.screenSimulcast
        ? [{scaleResolutionDownBy: 2, maxBitrate: 1_000_000, ...svcLayer('L1T2')}, {scaleResolutionDownBy: 1, maxBitrate: 4_000_000, ...svcLayer('L1T2')}]
        : [{maxBitrate: 4_000_000}];
  return codec ? {codec, mimeType: chosen, encodings} : {mimeType: chosen, encodings};
}
export function receivableCapabilities(caps: types.RtpCapabilities, handlerName?: string): types.RtpCapabilities {
  if (handlerName === 'Firefox120' || isChromium()) return caps;
  const av1 = new Set(caps.codecs?.flatMap(c => c.mimeType.toLowerCase() === 'video/av1' ? [c.preferredPayloadType] : []));
  return {...caps, codecs: caps.codecs?.filter(c => !av1.has(c.preferredPayloadType) && !av1.has(Number(c.parameters?.apt)))};
}
export function isSpatialSvcProducer(producer: types.Producer): boolean {
  return producer.kind === 'video' && producer.appData?.source !== 'screen'
    && producer.rtpParameters.encodings?.length === 1 && /^L3T/i.test(producer.rtpParameters.encodings[0]?.scalabilityMode ?? '');
}
export function producerVideoMimeType(producer: types.Producer): string | undefined {
  return producer.rtpParameters.codecs?.find(c => /^video\//i.test(c.mimeType) && !AUX_VIDEO_CODEC.test(c.mimeType))?.mimeType;
}
const svcLayerTarget = (layer: number) => SVC_TARGETS[layer <= 0 ? 0 : layer === 1 ? 1 : 2];
async function setActiveLayers(producer: types.Producer, highest: number): Promise<void> {
  const sender = producer.rtpSender, parameters = sender?.getParameters();
  if (!sender || !parameters?.encodings?.length) return;
  const settled = parameters.encodings.every((encoding, index) => (encoding.active !== false) === index <= highest);
  const { maxSpatialLayer } = producer;
  if (settled && (maxSpatialLayer === undefined || maxSpatialLayer === highest)) return;
  if (parameters.encodings.length > 1 && maxSpatialLayer !== highest) return producer.setMaxSpatialLayer(highest);
  parameters.encodings.forEach((encoding, index) => { encoding.active = index <= highest; });
  await sender.setParameters(parameters);
}
export async function applySvcSenderDemand(producer: types.Producer, layer: number): Promise<void> {
  if (layer < 0) return setActiveLayers(producer, layer);
  const sender = producer.rtpSender, initial: SvcEncoding | undefined = sender?.getParameters().encodings?.[0];
  if (!sender || !initial) return;
  const origMode = initial.scalabilityMode, t = svcLayerTarget(layer);
  const keepMode: Partial<SvcEncoding> = {scaleResolutionDownBy: t.scaleResolutionDownBy, maxBitrate: t.maxBitrate};
  let failure: unknown;
  for (const patch of [t, keepMode, {maxBitrate: t.maxBitrate}]) {
    const params = sender.getParameters(), enc: SvcEncoding | undefined = params.encodings?.[0];
    if (!enc) return;
    enc.active = true;
    Object.assign(enc, patch);
    if (patch === keepMode) { if (origMode !== undefined) enc.scalabilityMode = origMode; else delete enc.scalabilityMode; }
    try { await sender.setParameters(params); return; } catch (error) { failure = error; }
  }
  throw failure;
}
export async function applyVideoSenderDemand(producer: types.Producer, layer: number): Promise<void> {
  if (isSpatialSvcProducer(producer)) await applySvcSenderDemand(producer, layer);
  else await setActiveLayers(producer, layer);
}
