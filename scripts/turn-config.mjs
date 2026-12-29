import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { writeFileSync, renameSync, rmSync } from 'node:fs';

export function relayPortRange(env = process.env) {
  const min = Number(env.TURN_MIN_PORT ?? 20000);
  const max = Number(env.TURN_MAX_PORT ?? 32000);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1024 || max > 65535 || min > max || max - min > 12000)
    throw new Error('Invalid TURN relay range');
  return { min, max };
}

export async function localAddressTowards(remote) {
  const socket = createSocket('udp4');
  try {
    socket.connect(9, remote);
    await once(socket, 'connect');
    return socket.address().address;
  } finally {
    socket.close();
  }
}

export function relayAddressLines({ relay, external, peers }) {
  if (relay === '0.0.0.0') throw new Error('TURN_RELAY_IP must be one of this host\'s addresses, not 0.0.0.0');
  const allowed = relay !== external && peers.includes(external) ? [...peers, relay] : peers;
  return [
    `relay-ip=${relay}`,
    ...(relay === external ? [] : [`external-ip=${external}`]),
    ...allowed.map((ip) => `allowed-peer-ip=${ip}`),
  ];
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
