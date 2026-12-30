import { configureOwnedTurn, relayPortRange } from './turn-config.mjs';
import { mkdirSync, existsSync, writeFileSync, chmodSync, readFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
function assertIpLiteral(raw, label) {
  const value = String(raw ?? '').trim();
  if (!value || !isIP(value)) throw new Error(`${label} must be an IP literal`);
  return value;
}
const relayPorts = relayPortRange();
const config = resolve(process.env.TURN_CONFIG_FILE ?? '.dev/turnserver.conf');
const data = resolve(process.env.FLOCK_DATA_DIR ?? '.dev/data');
const secret = resolve(process.env.TURN_SECRET_FILE ?? resolve(data, 'turn-secret'));
const cliPassword = resolve(process.env.TURN_CLI_PASSWORD_FILE ?? resolve(data, 'turn-cli-password'));
mkdirSync(dirname(config), {recursive:true});
mkdirSync(dirname(secret), {recursive:true});
mkdirSync(dirname(cliPassword), {recursive:true});
if (!existsSync(secret)) {
  const tmpSecret = `${secret}.${process.pid}.tmp`;
  writeFileSync(tmpSecret, randomBytes(32).toString('hex'), {mode:0o600, flag:'wx'});
  chmodSync(tmpSecret, 0o600);
  renameSync(tmpSecret, secret);
}
const secretValue = readFileSync(secret, 'utf8').trim();
if (secretValue.length < 16 || /[\r\n]/.test(secretValue)) throw new Error('TURN secret must be a single-line string of at least 16 characters');
const certDir = dirname(config);
const cert = process.env.TURN_CERT_FILE ?? resolve(certDir,'turn-cert.pem'), key = process.env.TURN_KEY_FILE ?? resolve(certDir,'turn-key.pem');
if (!process.env.TURN_CERT_FILE && (!existsSync(cert) || !existsSync(key))) {
  const prefixed = resolve(process.env.TURN_INSTALL_PREFIX ?? '.dev/turn','bin/openssl');
  const stage = mkdtempSync(join(certDir, '.turn-key-'));
  chmodSync(stage, 0o700);
  try {
    const tmpKey = join(stage, 'turn-key.pem');
    const tmpCert = join(stage, 'turn-cert.pem');
    const cn = String(process.env.PUBLIC_IP ?? 'flock.local').replace(/[^A-Za-z0-9.:_-]/g, '');
    execFileSync(existsSync(prefixed) ? prefixed : 'openssl', ['req','-config','/dev/null','-x509','-newkey','rsa:2048','-nodes','-days','30','-subj',`/CN=${cn || 'flock.local'}`,'-keyout',tmpKey,'-out',tmpCert], {stdio:'ignore'});
    chmodSync(tmpKey, 0o600);
    renameSync(tmpKey, key);
    renameSync(tmpCert, cert);
  } finally {
    rmSync(stage, {recursive:true, force:true});
  }
}
if (!process.env.TURN_KEY_FILE) chmodSync(key,0o600);
const publicProfile = process.env.FLOCK_PROFILE === 'public';
const local = assertIpLiteral(process.env.TURN_LISTEN_IP ?? (publicProfile ? (process.env.RTC_LISTEN_IP ?? '0.0.0.0') : '127.0.0.1'), 'TURN_LISTEN_IP');
if (publicProfile && !process.env.PUBLIC_IP) throw new Error('PUBLIC_IP is required for public profile');
const external = assertIpLiteral(process.env.PUBLIC_IP ?? '127.0.0.1', 'PUBLIC_IP');
const peers = process.env.TURN_ALLOWED_PEER_IPS
  ? process.env.TURN_ALLOWED_PEER_IPS.split(',').map(s => s.trim()).filter(Boolean).map(ip => assertIpLiteral(ip, 'TURN_ALLOWED_PEER_IPS'))
  : [publicProfile ? external : '127.0.0.1'];
let relay = local;
if (local === '0.0.0.0' || local === '::') {
  const family = isIP(external) === 6 ? 'udp6' : 'udp4';
  const socket = createSocket(family);
  socket.connect(9, external);
  await once(socket, 'connect');
  relay = socket.address().address;
  socket.close();
}
const userQuota = (3 + 1) * 3;
const totalQuota = Math.min(1000 * userQuota, relayPorts.max - relayPorts.min + 1);
const maxBps = Math.max(0, Number(process.env.TURN_MAX_BPS ?? 1_500_000) || 0);
const bpsCapacity = Math.max(0, Number(process.env.TURN_BPS_CAPACITY ?? 0) || 0);
const lines = [
 `listening-ip=${local}`, `relay-ip=${relay}`,
 `listening-port=${process.env.TURN_PORT ?? 3478}`,`tls-listening-port=${process.env.TURN_TLS_PORT ?? 5349}`,
 `min-port=${relayPorts.min}`,`max-port=${relayPorts.max}`,
 ...(publicProfile ? [`external-ip=${external}`] : []),
 'realm=flock.local','fingerprint','use-auth-secret',`static-auth-secret=${secretValue}`,
 `cert=${cert}`,`pkey=${key}`,'no-multicast-peers','no-tcp-relay','no-dtls',
 ...(maxBps > 0 ? [`max-bps=${maxBps}`] : []),
 ...(bpsCapacity > 0 ? [`bps-capacity=${bpsCapacity}`] : []),
 `user-quota=${userQuota}`,`total-quota=${totalQuota}`,'relay-threads=2','no-software-attribute',
 'log-file=stdout','simple-log',`pidfile=${config.replace(/\.conf$/, '')}.internal.pid`,
 ...peers.flatMap(ip=>publicProfile&&ip===external&&relay!==ip?[ip,relay]:[ip]).map(ip=>`allowed-peer-ip=${ip}`),
 ...['0.0.0.0-255.255.255.255','::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'].map(r=>`denied-peer-ip=${r}`),
 ...(publicProfile ? [] : ['allow-loopback-peers']),
];
configureOwnedTurn(config, cliPassword,
 process.env.TURN_CLI_PORT ?? 5766, lines, totalQuota + 64);
