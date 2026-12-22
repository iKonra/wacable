// Installs the package exactly as npm would publish it and uses it from a clean
// project: ESM, CommonJS, types, the CLI, and the tests `wacable init` writes.
//   npm run build && npm run test:package
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wacable-package-'));
const win = process.platform === 'win32';
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], shell: win && cmd === 'npm' });

try {
  const [packed] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', tmp], repo));
  const files = packed.files.map((f) => f.path);
  assert.ok(!files.some((f) => f.endsWith('.map')), 'source maps are not published');
  assert.ok(packed.unpackedSize < 7e6, `the package grew to ${packed.unpackedSize} bytes`);

  // the project `init` writes, on the packed tarball
  const cli = path.join(repo, 'dist', 'cli.js');
  assert.equal(run('node', [cli, '--version'], tmp).trim(), pkg.version);
  run('node', [cli, 'init', 'bot'], tmp);
  const bot = path.join(tmp, 'bot');
  const manifest = path.join(bot, 'package.json');
  const project = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  project.dependencies[pkg.name] = `file:${path.join(tmp, packed.filename)}`;
  fs.writeFileSync(manifest, JSON.stringify(project, null, 2));
  run('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline'], bot);
  run('node', ['--test'], bot);

  const use = `
    const bytes = createNativeTransport().protoCodec;
    if (bytes.decode(bytes.encode({ conversation: 'hola' })).conversation !== 'hola') throw new Error('protobuf');
    if (typeof LineManager !== 'function' || !renderQr('x') || !createFakeWhatsApp().transport) throw new Error('exports');`;
  fs.writeFileSync(path.join(bot, 'esm.mjs'), `import { LineManager, createNativeTransport, renderQr } from '${pkg.name}';\nimport { createFakeWhatsApp } from '${pkg.name}/testing';${use}`);
  fs.writeFileSync(path.join(bot, 'cjs.cjs'), `const { LineManager, createNativeTransport, renderQr } = require('${pkg.name}');\nconst { createFakeWhatsApp } = require('${pkg.name}/testing');${use}`);
  run('node', ['esm.mjs'], bot);
  run('node', ['cjs.cjs'], bot);
  assert.equal(run('node', [path.join('node_modules', pkg.name, 'dist', 'cli.js'), '-v'], bot).trim(), pkg.version);

  // declarations, as a strict TypeScript project sees them
  fs.writeFileSync(path.join(bot, 'types.mts'), `
import { LineManager, textOf, type Line } from '${pkg.name}';
import { createFakeWhatsApp } from '${pkg.name}/testing';
const wa = createFakeWhatsApp();
const m = new LineManager({ ...wa.options() });
m.on('message', async (line: Line, msg) => { const t: string | undefined = textOf(msg); await line.reply(msg, t ?? '', { wait: 1000 }); });
const got: string | undefined = textOf(await wa.user('1').ask('hi', /x/));
export { got };
`);
  run('node', [path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--strict', '--skipLibCheck', '--module', 'nodenext', '--target', 'es2022', '--typeRoots', path.join(repo, 'node_modules', '@types'), '--types', 'node', 'types.mts'], bot);

  console.log(`package ok: ${files.length} files, ${(packed.size / 1e6).toFixed(2)} MB packed, ${(packed.unpackedSize / 1e6).toFixed(1)} MB unpacked`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
