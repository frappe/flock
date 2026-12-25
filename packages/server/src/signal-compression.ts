import type {PerMessageDeflateOptions} from 'ws';

const WINDOW_BITS = 12;
const SMALLEST_COMPRESSED_FRAME = 48;
const SECRET_REPLIES = new Set(['join', 'renew', 'createTransport', 'restartIce', 'resumeSignal', 'enterLobby']);

export function signalDeflate(offer: string | undefined, setting = process.env.FLOCK_WS_DEFLATE): PerMessageDeflateOptions | false {
  if (setting?.trim() === '0' || !offer?.includes('permessage-deflate')) return false;
  if (Number(/server_max_window_bits="?(\d+)/.exec(offer)?.[1] ?? WINDOW_BITS) < WINDOW_BITS) return false;
  const options: PerMessageDeflateOptions = {
    serverMaxWindowBits: WINDOW_BITS,
    concurrencyLimit: 16,
    zlibDeflateOptions: {level: 3, memLevel: 5, chunkSize: 1024},
    zlibInflateOptions: {chunkSize: 2048},
  };
  if (/client_max_window_bits(?!=)/.test(offer)) options.clientMaxWindowBits = WINDOW_BITS;
  return options;
}

export const compressFrame = (frame: string) => frame.length >= SMALLEST_COMPRESSED_FRAME;
export const carriesSecret = (method: unknown) => typeof method === 'string' && SECRET_REPLIES.has(method);
