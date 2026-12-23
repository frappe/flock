import type {types} from 'mediasoup-client';

const WINDOW_MS = 20_000;
const CHECK_MS = 1000;
const PULSE_MS = 300;
const REDUCED = 0.9;
const RESTORE_ATTEMPTS = 20;
const RESTORE_RETRY_MS = 100;

const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

async function bandwidthLimited(sender: RTCRtpSender): Promise<boolean> {
  for (const stat of (await sender.getStats()).values()) {
    if (stat.type === 'outbound-rtp' && stat.active !== false && stat.qualityLimitationReason === 'bandwidth') return true;
  }
  return false;
}

async function restore(producer: types.Producer, sender: RTCRtpSender, index: number, reduced: number, original: number): Promise<boolean> {
  for (let attempt = 0; attempt < RESTORE_ATTEMPTS && !producer.closed; attempt++) {
    const parameters = sender.getParameters();
    const encoding = parameters.encodings[index];
    if (encoding?.maxBitrate !== reduced) return true;
    encoding.maxBitrate = original;
    try { await sender.setParameters(parameters); } catch { await wait(RESTORE_RETRY_MS); }
  }
  return sender.getParameters().encodings[index]?.maxBitrate !== reduced;
}

async function pulse(producer: types.Producer, sender: RTCRtpSender): Promise<boolean> {
  const parameters = sender.getParameters();
  const index = parameters.encodings.map(encoding => encoding.active !== false).lastIndexOf(true);
  const encoding = parameters.encodings[index];
  const original = encoding?.maxBitrate;
  if (!encoding || !original) return true;
  const reduced = Math.round(original * REDUCED);
  encoding.maxBitrate = reduced;
  try { await sender.setParameters(parameters); } catch { return true; }
  await wait(PULSE_MS);
  return restore(producer, sender, index, reduced, original);
}

export async function probeUplink(producer: types.Producer, exclusive: (run: () => Promise<void>) => Promise<void>, now = () => performance.now()): Promise<void> {
  const deadline = now() + WINDOW_MS;
  let restored = true;
  while (restored) {
    await wait(CHECK_MS);
    const sender = producer.rtpSender;
    if (producer.closed || !sender || now() >= deadline) return;
    if (producer.paused || !(await bandwidthLimited(sender).catch(() => false))) continue;
    await exclusive(async () => {
      if (producer.closed || producer.paused || producer.rtpSender !== sender || now() >= deadline) return;
      restored = await pulse(producer, sender);
    });
  }
}
