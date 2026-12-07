import { configureOwnedTurn, relayPortRange } from './turn-config.mjs';
import { mkdirSync, existsSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
const relayPorts = relayPortRange();
const data = resolve(process.env.FLOCK_DATA_DIR ?? '.dev/data');
mkdirSync(data, {recursive:true});
const secret = resolve(data, 'turn-secret');
if (!existsSync(secret)) writeFileSync(secret, randomBytes(32).toString('hex'), {mode:0o600});
chmodSync(secret, 0o600);
// A TURN host with a DNS name passes its CA-issued certificate; otherwise self-signed.
const cert = process.env.TURN_CERT_FILE ?? resolve(data,'turn-cert.pem'), key = process.env.TURN_KEY_FILE ?? resolve(data,'turn-key.pem');
if (!process.env.TURN_CERT_FILE && (!existsSync(cert) || !existsSync(key))) {
  // TURN_USE_SYSTEM_OPENSSL builds symlink the system binary into the prefix;
  // fall back to PATH for prefixes installed before that symlink existed.
  const prefixed = resolve(process.env.TURN_INSTALL_PREFIX ?? '.dev/turn','bin/openssl');
  execFileSync(existsSync(prefixed) ? prefixed : 'openssl', ['req','-config','/dev/null','-x509','-newkey','rsa:2048','-nodes','-days','30','-subj',`/CN=${process.env.PUBLIC_IP ?? '103.48.90.246'}`,'-keyout',key,'-out',cert], {stdio:'ignore'});
}
if (!process.env.TURN_KEY_FILE) chmodSync(key,0o600);
const publicProfile = process.env.FLOCK_PROFILE === 'public';
const local = process.env.TURN_LISTEN_IP ?? (publicProfile ? '172.16.0.2' : '127.0.0.1');
const external = process.env.PUBLIC_IP ?? '103.48.90.246';
// A separate TURN host relays only to the media hosts' announced addresses.
const peers = process.env.TURN_ALLOWED_PEER_IPS?.split(',').filter(Boolean) ?? [publicProfile ? external : '127.0.0.1'];
// Three PeerConnections and one overlapping send ICE restart can each
// allocate relay ports for all three TURN URLs.
const userQuota = (3 + 1) * 3;
const totalQuota = Math.min(1000 * userQuota, relayPorts.max - relayPorts.min + 1);
const lines = [
 `listening-ip=${local}`, `relay-ip=${local}`,
 `listening-port=${process.env.TURN_PORT ?? 3478}`,`tls-listening-port=${process.env.TURN_TLS_PORT ?? 5349}`,
 `min-port=${relayPorts.min}`,`max-port=${relayPorts.max}`,
 ...(publicProfile ? [`external-ip=${external}/${local}`] : []),
 'realm=flock.local','fingerprint','use-auth-secret',`static-auth-secret=${readFileSync(secret,'utf8').trim()}`,
 `cert=${cert}`,`pkey=${key}`,'no-multicast-peers','no-tcp-relay', 
 `user-quota=${userQuota}`,`total-quota=${totalQuota}`,'relay-threads=2','no-software-attribute',
 'log-file=stdout','simple-log',`pidfile=${resolve('.dev/turnserver.internal.pid')}`,
 // Allow only the SFU address in development. Public profile needs no private exception.
 ...peers.map(ip=>`allowed-peer-ip=${ip}`),
 ...['0.0.0.0-255.255.255.255','::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'].map(r=>`denied-peer-ip=${r}`),
 ...(publicProfile ? [] : ['allow-loopback-peers']),
];
// Coturn allow rules take precedence over denies. Deny-all prevents an arbitrary Internet relay.
// Keep 64 rows of slack above quota for the supervisor's complete session listing.
configureOwnedTurn('.dev/turnserver.conf', resolve(data,'turn-cli-password'),
 process.env.TURN_CLI_PORT ?? 5766, lines, totalQuota + 64);
