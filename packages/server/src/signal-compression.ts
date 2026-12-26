import type {PerMessageDeflateOptions} from 'ws';

const WINDOW_BITS = 12;
const SMALLEST_COMPRESSED_FRAME = 48;
const SECRET_REPLIES = new Set(['join', 'renew', 'createTransport', 'restartIce', 'resumeSignal', 'enterLobby']);

const EXTENSION = /^[ \t]*[\w-]+(?:[ \t]*;[ \t]*[\w-]+(?:=(?:[\w.-]+|"[\w.-]+"))?)*[ \t]*$/;

type Offer = {server?: number; client?: number | true};

function readOffer(parameters: string[]): Offer | undefined {
  const offer: Offer = {}, seen = new Set<string>();
  for (const parameter of parameters) {
    const [name, quoted] = parameter.split('='), value = quoted?.replaceAll('"', '');
    if (seen.has(name)) return undefined;
    seen.add(name);
    if (name === 'client_max_window_bits' && value === undefined) { offer.client = true; continue; }
    if (name === 'client_max_window_bits' || name === 'server_max_window_bits') {
      const bits = Number(value);
      if (!Number.isInteger(bits) || bits < 8 || bits > 15) return undefined;
      if (name === 'server_max_window_bits') offer.server = bits; else offer.client = bits;
    } else if (!['server_no_context_takeover', 'client_no_context_takeover'].includes(name) || value !== undefined) return undefined;
  }
  return offer;
}

export function signalDeflate(header: string | undefined, setting = process.env.FLOCK_WS_DEFLATE): PerMessageDeflateOptions | false {
  if (setting?.trim() === '0' || !header) return false;
  const extensions = header.split(',');
  if (header !== header.trim() || !extensions.every(part => EXTENSION.test(part))) return false;
  const offers = extensions.map(part => part.split(';').map(value => value.trim()))
    .filter(([name]) => name === 'permessage-deflate').map(([, ...parameters]) => readOffer(parameters));
  if (!offers.length || !offers.every(offer => offer && (offer.server ?? WINDOW_BITS) >= WINDOW_BITS)) return false;
  const options: PerMessageDeflateOptions = {
    serverMaxWindowBits: WINDOW_BITS,
    clientNoContextTakeover: true,
    concurrencyLimit: 16,
    zlibDeflateOptions: {level: 3, memLevel: 5, chunkSize: 1024},
    zlibInflateOptions: {chunkSize: 2048},
  };
  if (offers.every(offer => offer?.client === true || (offer?.client ?? 0) >= WINDOW_BITS)) options.clientMaxWindowBits = WINDOW_BITS;
  return options;
}

export const compressFrame = (frame: string) => frame.length >= SMALLEST_COMPRESSED_FRAME;
export const carriesSecret = (method: unknown) => typeof method === 'string' && SECRET_REPLIES.has(method);
