import { randomBytes } from 'node:crypto';
import { writeFileSync, renameSync, rmSync } from 'node:fs';

export function relayPortRange(env = process.env) {
  const min = Number(env.TURN_MIN_PORT ?? 20000);
  const max = Number(env.TURN_MAX_PORT ?? 32000);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1024 || max > 65535 || min > max || max - min > 12000)
    throw new Error('Invalid TURN relay range');
  return { min, max };
}

export function configureOwnedTurn(config, passwordFile, cliPort, lines, cliMaxOutputSessions = 256) {
  const port = Number(cliPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid TURN CLI port');
  const password = randomBytes(24).toString('hex');
  const writePrivate = (path, contents) => {
    const staged = path+'.'+randomBytes(8).toString('hex')+'.tmp';
    try {
      writeFileSync(staged, contents, {mode:0o600, flag:'wx'});
      renameSync(staged,path);
    } finally {
      rmSync(staged,{force:true});
    }
  };
  writePrivate(passwordFile, password+'\n');
  writePrivate(config, [...lines,
    'cli', 'cli-ip=127.0.0.1', `cli-port=${port}`, `cli-password=${password}`,
    `cli-max-output-sessions=${cliMaxOutputSessions}`, 'max-allocate-lifetime=300',
  ].join('\n')+'\n');
}

function splitReceiveTurnProfile(participants, urls, minPort, maxPort) {
  const userQuota = (2 + 1 + 1) * urls.length;
  const totalQuota = participants * userQuota;
  if (totalQuota > maxPort - minPort + 1)
    throw new Error('Split receive TURN quota exceeds the relay port pool');
  return Object.freeze({ urls: Object.freeze(urls), minPort, maxPort, userQuota, totalQuota });
}

const publicHost = process.env.PUBLIC_IP ?? '127.0.0.1';
export const suitePilotTurn = splitReceiveTurnProfile(25, [
  `turn:${publicHost}:13479?transport=udp`,
  `turn:${publicHost}:13479?transport=tcp`,
], 50650, 50849);
export const suiteCrosshostTurn = splitReceiveTurnProfile(2, [
  `turn:${publicHost}:13478?transport=udp`,
], 50620, 50640);
