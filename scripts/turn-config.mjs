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
