// The hand-over's one promise: a folder is used only when every byte and every
// key input is the same, and any doubt leaves the job to generate. Each test
// drives the real command line the action runs, in a tree laid out the way a
// symlinking package manager lays one out.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { differences, keyParts, readDescriptor, sha256 } from '../artifact.mjs';

const CLI = fileURLToPath(new URL('../main.mjs', import.meta.url));
const DESCRIPTOR = 'codegen.json';
const STORE = 'node_modules/.store/lib@1/node_modules';
const OUT = `${STORE}/.gen`;
const describe_ = {
  name: 'demo-client', anchor: 'pkg/node_modules/lib', path: '../.gen',
  inputs: ['pkg/schema', 'pkg/gen.config', 'patches/lib@*', 'lock.yaml'], env: ['GEN_MODE'], command: 'gen',
};

const put = (root, file, text) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};

/** An installed checkout; `generated` says whether the generator has run. */
function tree(t, { generated = false, descriptor = describe_ } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'generated-artifact-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  put(root, DESCRIPTOR, JSON.stringify(descriptor));
  put(root, 'pkg/schema/a.model', 'model A');
  put(root, 'pkg/schema/deep/b.model', 'model B');
  put(root, 'pkg/gen.config', 'config');
  put(root, 'patches/lib@1.patch', 'patch');
  put(root, 'lock.yaml', 'lock');
  put(root, `${STORE}/lib/index.js`, 'lib');
  mkdirSync(path.join(root, 'pkg/node_modules'), { recursive: true });
  symlinkSync(path.join('../..', STORE, 'lib'), path.join(root, 'pkg/node_modules/lib'));
  if (generated) {
    put(root, `${OUT}/client/index.js`, 'generated client\n'.repeat(500));
    put(root, `${OUT}/client/query.wasm`, Buffer.from([0, 1, 2, 255]));
  }
  return { root, temp: path.join(base, 'temp'), output: path.join(base, 'output') };
}

function cli(where, args, env = {}) {
  mkdirSync(where.temp, { recursive: true });
  writeFileSync(where.output, '');
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: where.root, encoding: 'utf8',
    env: { PATH: process.env.PATH, RUNNER_TEMP: where.temp, GITHUB_OUTPUT: where.output, DESCRIPTOR, ...env },
  });
  const outputs = Object.fromEntries(readFileSync(where.output, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, outputs };
}

/** The producer job: returns the folder that would be uploaded. */
function produce(t, options) {
  const where = tree(t, { generated: true, ...options });
  const { directory } = cli(where, ['begin'], { MODE: 'produce' }).outputs;
  const packed = cli(where, ['produce']);
  return { ...where, directory, packed };
}

/** The consumer job: `spoil` edits the tree or the download before the restore. */
function consume(t, directory, spoil = () => {}, env = {}) {
  const where = tree(t);
  const begun = cli(where, ['begin'], { MODE: 'restore', ...env });
  if (directory) cpSync(directory, begun.outputs.directory, { recursive: true });
  spoil(where.root, begun.outputs.directory);
  const restored = cli(where, ['restore'], env);
  return { ...where, begun, restored, check: () => cli(where, ['check', where.root, 'demo-client'], env) };
}

const lines = (run) => run.stdout.split('\n').filter((l) => l.startsWith('generated-artifact '));

function assertGenerates(job, why) {
  assert.equal(job.restored.status, 0, 'a hand-over problem never fails the job');
  assert.equal(job.restored.outputs.restored, undefined);
  assert.equal(lines(job.restored).length, 1, job.restored.stdout);
  assert.match(lines(job.restored)[0], /^generated-artifact demo-client: generated here: /);
  assert.match(lines(job.restored)[0], why);
  assert.ok(!existsSync(path.join(job.root, OUT)), 'nothing was written');
  assert.deepEqual(readdirSync(path.join(job.root, STORE)), ['lib'], 'no staging folder is left');
  const check = job.check();
  assert.equal(check.status, 1, 'the generate step must generate');
  assert.equal(check.stdout, '', 'the reason is printed once per job');
}

test('a later job restores the same bytes and may skip its generate', (t) => {
  const made = produce(t);
  assert.equal(made.packed.outputs.ready, 'true');
  assert.deepEqual(readdirSync(made.directory).sort(), ['manifest.json', 'payload.gz']);
  const job = consume(t, made.directory);
  assert.equal(job.begun.outputs.name, 'generated-demo-client');
  assert.equal(job.restored.outputs.restored, 'true');
  assert.equal(lines(job.restored).length, 1);
  assert.match(lines(job.restored)[0], /^generated-artifact demo-client: restored in \d+\.\d s \(2 files, /);
  for (const file of ['client/index.js', 'client/query.wasm']) {
    assert.deepEqual(readFileSync(path.join(job.root, OUT, file)), readFileSync(path.join(made.root, OUT, file)));
  }
  assert.equal(job.check().status, 0);
  assert.equal(job.check().stdout, '');
});

test('a restore replaces what the install left there, whole', (t) => {
  const made = produce(t);
  const job = consume(t, made.directory, (root) => put(root, `${OUT}/client/stub.js`, 'stub'));
  assert.equal(job.restored.outputs.restored, 'true');
  assert.deepEqual(readdirSync(path.join(job.root, OUT, 'client')).sort(), ['index.js', 'query.wasm']);
  assert.deepEqual(readdirSync(path.join(job.root, STORE)).sort(), ['.gen', 'lib']);
});

test('nothing published, or a failed download: generate', (t) => {
  assertGenerates(consume(t, null), /no artifact to download yet/);
});

test('half an artifact, a truncated one, a changed one: generate', (t) => {
  const { directory } = produce(t);
  assertGenerates(consume(t, directory, (_, d) => rmSync(path.join(d, 'payload.gz'))), /incomplete/);
  assertGenerates(consume(t, directory, (_, d) => truncateSync(path.join(d, 'payload.gz'), 40)), /damaged \(payload hash\)/);
  assertGenerates(consume(t, directory, (_, d) => truncateSync(path.join(d, 'manifest.json'), 40)), /manifest is damaged/);
  assertGenerates(consume(t, directory, (_, d) => writeFileSync(path.join(d, 'manifest.json'), 'null')), /another kind/);
});

/** Rewrite the manifest (and payload) consistently, as only a wrong producer could. */
function forge(edit) {
  return (_, d) => {
    const file = path.join(d, 'manifest.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    let raw = gunzipSync(readFileSync(path.join(d, 'payload.gz')));
    raw = edit(manifest, raw) ?? raw;
    const payload = gzipSync(raw);
    writeFileSync(path.join(d, 'payload.gz'), payload);
    writeFileSync(file, JSON.stringify({ ...manifest, payload: sha256(payload) }));
  };
}

test('a file list that lies about its bytes or its paths: generate', (t) => {
  const { directory } = produce(t);
  assertGenerates(consume(t, directory, forge((m) => { m.files[0].path = '../escape.js'; })), /file list is damaged/);
  assertGenerates(consume(t, directory, forge((m) => { m.files[0].path = '/tmp/escape.js'; })), /file list is damaged/);
  assertGenerates(consume(t, directory, forge((m) => { m.files[1].path = m.files[0].path; })), /file list is damaged/);
  assertGenerates(consume(t, directory, forge((m, raw) => raw.subarray(1))), /damaged \(length\)/);
  assertGenerates(consume(t, directory, forge((m, raw) => { const b = Buffer.from(raw); b[0] ^= 1; return b; })), /damaged \(client\/index\.js\)/);
});

test('every key input that differs is refused, by name', (t) => {
  const { directory } = produce(t);
  const edits = {
    'pkg/schema': (root) => put(root, 'pkg/schema/a.model', 'model A2'),
    'pkg/gen.config': (root) => put(root, 'pkg/gen.config', 'other'),
    'patches/lib@*': (root) => put(root, 'patches/lib@1.patch', 'other'),
    'lock.yaml': (root) => put(root, 'lock.yaml', 'other'),
  };
  for (const [input, edit] of Object.entries(edits)) {
    const job = consume(t, directory, edit);
    assertGenerates(job, /was generated from another /);
    assert.ok(lines(job.restored)[0].endsWith(`another input ${input}`), lines(job.restored)[0]);
  }
  assertGenerates(consume(t, directory, (root) => put(root, 'pkg/schema/c.model', 'new')), /another input pkg\/schema$/);
  assertGenerates(consume(t, directory, (root) => rmSync(path.join(root, 'pkg/schema/deep'), { recursive: true })), /another input pkg\/schema$/);
  assertGenerates(consume(t, directory, () => {}, { GEN_MODE: 'debug' }), /another \$GEN_MODE$/);
  assertGenerates(consume(t, directory, (root) => rmSync(path.join(root, 'lock.yaml'))), /key input lock\.yaml is missing/);
  assertGenerates(consume(t, directory, (root) => put(root, DESCRIPTOR, JSON.stringify({ ...describe_, command: 'gen --fast' }))), /another descriptor$/);
});

test('the Node version and the platform are in the key', (t) => {
  const { root } = tree(t);
  const descriptor = readDescriptor(root, DESCRIPTOR);
  const ours = keyParts(root, descriptor);
  assert.equal(ours['Node version'], process.version);
  assert.deepEqual(differences(ours, keyParts(root, descriptor, { node: 'v1.2.3' })), ['Node version']);
  assert.deepEqual(differences(ours, keyParts(root, descriptor, { platform: 'plan9-mips' })), ['platform']);
  assert.deepEqual(differences(ours, keyParts(root, descriptor)), []);
});

test('an environment value is never published', (t) => {
  const where = tree(t, { generated: true });
  const env = { GEN_MODE: 'a-secret-value' };
  const { directory } = cli(where, ['begin'], { MODE: 'produce', ...env }).outputs;
  assert.equal(cli(where, ['produce'], env).outputs.ready, 'true');
  assert.ok(!readFileSync(path.join(directory, 'manifest.json'), 'utf8').includes(env.GEN_MODE));
});

test('a tree or folder that changes after the restore is not used', (t) => {
  const { directory } = produce(t);
  const spoils = [
    [(root) => put(root, 'pkg/schema/a.model', 'edited later'), /another input pkg\/schema/],
    [(root) => put(root, `${OUT}/client/index.js`, 'rewritten'), /restored folder has changed/],
    // The same size: only the bytes tell.
    [(root) => put(root, `${OUT}/client/index.js`, 'Generated client\n'.repeat(500)), /restored folder has changed/],
    [(root) => rmSync(path.join(root, OUT), { recursive: true }), /restored folder is gone/],
  ];
  for (const [spoil, why] of spoils) {
    const job = consume(t, directory);
    assert.equal(job.check().status, 0);
    spoil(job.root);
    const check = job.check();
    assert.equal(check.status, 1);
    assert.match(check.stdout, why);
  }
});

test('a restore stopped by its time limit is not trusted, and is reported', (t) => {
  const where = tree(t);
  cli(where, ['begin'], { MODE: 'restore' });
  const check = cli(where, ['check', where.root, 'demo-client']);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /^generated-artifact demo-client: generated here: the restore did not finish$/m);
});

test('a producer with nothing generated publishes nothing and stays green', (t) => {
  const where = tree(t);
  cli(where, ['begin'], { MODE: 'produce' });
  const packed = cli(where, ['produce']);
  assert.equal(packed.status, 0);
  assert.equal(packed.outputs.ready, undefined);
  assert.match(packed.stdout, /not published: nothing was generated/);
});

test('a bad descriptor never fails the job', (t) => {
  const bad = [
    { ...describe_, name: '*' }, { ...describe_, inputs: [] }, { ...describe_, anchor: '' },
  ];
  for (const descriptor of bad) {
    const where = tree(t, { descriptor });
    const begun = cli(where, ['begin'], { MODE: 'restore' });
    assert.equal(begun.status, 0);
    assert.equal(begun.outputs.name, undefined);
    assert.match(begun.stdout, /generated here: the descriptor/);
  }
  const missing = cli(tree(t), ['begin'], { MODE: 'restore', DESCRIPTOR: 'none.json' });
  assert.equal(missing.status, 0);
  assert.match(missing.stdout, /cannot be read/);
});

test('a folder outside the repository, or around its own anchor, is refused', (t) => {
  for (const [where, why] of [['../../../../../../../elsewhere', /outside the repository/], ['..', /contains its own anchor/]]) {
    const job = tree(t, { generated: true, descriptor: { ...describe_, path: where } });
    cli(job, ['begin'], { MODE: 'produce' });
    assert.match(cli(job, ['produce']).stdout, why);
  }
});

test('an input or a variable named like a fixed part of the key does not replace it', (t) => {
  const names = ['platform', 'Node version', 'descriptor'];
  const { root } = tree(t, { descriptor: { ...describe_, inputs: names, env: names } });
  for (const name of names) put(root, name, 'the same in both jobs');
  const descriptor = readDescriptor(root, DESCRIPTOR);
  const key = (options) => keyParts(root, descriptor, { env: {}, ...options });
  assert.equal(Object.keys(key()).length, 9);
  assert.deepEqual(differences(key(), key({ platform: 'plan9-mips' })), ['platform']);
  assert.deepEqual(differences(key(), key({ node: 'v1.2.3' })), ['Node version']);
  assert.deepEqual(differences(key(), key({ env: { platform: 'x' } })), ['$platform']);
  assert.deepEqual(differences(key(), keyParts(root, { ...descriptor, text: 'other' }, { env: {} })), ['descriptor']);
});

test('an executable file stays executable, and no other becomes one', (t) => {
  const where = tree(t, { generated: true });
  chmodSync(path.join(where.root, OUT, 'client/query.wasm'), 0o755);
  const { directory } = cli(where, ['begin'], { MODE: 'produce' }).outputs;
  cli(where, ['produce']);
  const job = consume(t, directory);
  const executable = (file) => (statSync(path.join(job.root, OUT, 'client', file)).mode & 0o100) !== 0;
  assert.deepEqual([executable('query.wasm'), executable('index.js')], [true, false]);
});

test('a symlink in the generated folder is not published', (t) => {
  const where = tree(t, { generated: true });
  symlinkSync('index.js', path.join(where.root, OUT, 'client/link.js'));
  cli(where, ['begin'], { MODE: 'produce' });
  const packed = cli(where, ['produce']);
  assert.equal(packed.outputs.ready, undefined);
  assert.match(packed.stdout, /not published: client\/link\.js is neither a file nor a folder/);
});

test('an input outside the repository is refused', (t) => {
  const where = tree(t, { generated: true, descriptor: { ...describe_, inputs: ['../outside.txt'] } });
  put(where.root, '../outside.txt', 'not ours');
  cli(where, ['begin'], { MODE: 'produce' });
  assert.match(cli(where, ['produce']).stdout, /not published: key input \.\.\/outside\.txt is outside the repository/);
});

test('a payload that unpacks to more than it lists, or lists too much, is not unpacked whole', (t) => {
  const { directory } = produce(t);
  assertGenerates(consume(t, directory, forge((m, raw) => Buffer.concat([raw, Buffer.alloc(1e6)]))), /larger than/);
  assertGenerates(consume(t, directory, forge((m) => { m.files[0].size = 513 * 1024 * 1024; })), /the artifact is too large/);
});

test('when the swap fails, the folder that was there is put back', (t) => {
  const { directory } = produce(t);
  const where = tree(t);
  put(where.root, `${OUT}/client/stub.js`, 'stub');
  cpSync(directory, cli(where, ['begin'], { MODE: 'restore' }).outputs.directory, { recursive: true });
  // The disk refuses the second rename, the one that puts the new folder in place.
  const preload = path.join(path.dirname(where.root), 'refuse.mjs');
  writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (String(from).endsWith('/new')) throw new Error('disk refused'); rename(from, to); };
    syncBuiltinESMExports();`);
  const restored = cli(where, ['restore'], { NODE_OPTIONS: `--import=${preload}` });
  assert.equal(restored.status, 0);
  assert.match(restored.stdout, /generated here: disk refused/);
  assert.equal(readFileSync(path.join(where.root, OUT, 'client/stub.js'), 'utf8'), 'stub');
  assert.deepEqual(readdirSync(path.join(where.root, STORE)).sort(), ['.gen', 'lib']);
});

test('a second begin forgets what an earlier one downloaded', (t) => {
  const { directory } = produce(t);
  const where = tree(t);
  cpSync(directory, cli(where, ['begin'], { MODE: 'restore' }).outputs.directory, { recursive: true });
  cli(where, ['begin'], { MODE: 'restore' });
  assert.match(cli(where, ['restore']).stdout, /generated here: this run has no artifact/);
});

test('check answers "generate" when it is called wrong', (t) => {
  assert.equal(cli(tree(t), ['check']).status, 1);
});
