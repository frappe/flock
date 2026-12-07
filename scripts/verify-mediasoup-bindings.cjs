const { createHash } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { resolve } = require('node:path');
const { bindings } = require('./mediasoup-release.json');

function files(directory, prefix) {
  return readdirSync(resolve(directory, prefix), { withFileTypes: true }).flatMap((entry) => {
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) return files(directory, path);
    if (entry.isFile()) return [path];
    throw new Error(`Unexpected entry in mediasoup bindings: ${path}`);
  });
}

function verifyMediasoupBindings(directory) {
  try {
    const paths = [...files(directory, './node/lib'), './package.json'].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const digest = createHash('sha256');
    for (const path of paths) {
      const content = createHash('sha256').update(readFileSync(resolve(directory, path))).digest('hex');
      digest.update(`${content}  ${path}\n`);
    }
    if (digest.digest('hex') === bindings.sha256) return;
  } catch (cause) {
    throw new Error(bindingsError, { cause });
  }
  throw new Error(bindingsError);
}

const bindingsError = 'Installed mediasoup bindings do not match the locked npm package. Move node_modules/mediasoup aside and reinstall with scripts/install.sh.';

if (require.main === module) {
  try {
    verifyMediasoupBindings(process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { verifyMediasoupBindings };
