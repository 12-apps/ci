// Hand one generated folder from the job that generated it to the later jobs
// of the same workflow run. This file knows nothing about what is generated:
// a descriptor in the consumer's repository names the folder, everything the
// generator reads, and the command.
//
// The rule every function here serves: uncertainty means "generate". Nothing
// is written to the target before every byte has been checked, and a reader
// that finds anything unexpected throws a sentence that says what it was.
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export const MANIFEST = 'manifest.json';
export const PAYLOAD = 'payload.gz';
const VERSION = 1;
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 20_000;

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

const list = (value, what) => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim() !== '')) {
    throw new Error(`the descriptor's \`${what}\` must be a list of strings`);
  }
  return value;
};

/** Read and check the consumer's descriptor. Its own text is part of the key. */
export function readDescriptor(root, file) {
  const target = path.resolve(root, file);
  if (!inside(path.resolve(root), target)) throw new Error(`the descriptor ${file} is outside the repository`);
  let text;
  try {
    text = readFileSync(target, 'utf8');
  } catch {
    throw new Error(`the descriptor ${file} cannot be read`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`the descriptor ${file} is not JSON`);
  }
  // The name becomes an artifact name, a file name and a glob: keep it plain.
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(value?.name ?? '')) {
    throw new Error("the descriptor's `name` must be lower-case letters, digits and dashes");
  }
  for (const field of ['anchor', 'path', 'command']) {
    if (typeof value[field] !== 'string' || value[field].trim() === '') {
      throw new Error(`the descriptor's \`${field}\` is missing`);
    }
  }
  if (list(value.inputs, 'inputs').length === 0) throw new Error("the descriptor's `inputs` is empty");
  const env = list(value.env ?? [], 'env');
  return { name: value.name, anchor: value.anchor, path: value.path, command: value.command, inputs: value.inputs, env, text };
}

/**
 * The generated folder in this tree. `anchor` is resolved through its symlinks
 * first, because a package manager may keep the real folder under a name that
 * only its own links know; `path` is then relative to where it really is.
 */
export function targetOf(root, descriptor) {
  const real = realpathSync(root);
  let anchor;
  try {
    anchor = realpathSync(path.join(root, descriptor.anchor));
  } catch {
    throw new Error(`${descriptor.anchor} does not exist (are the dependencies installed?)`);
  }
  const target = path.resolve(anchor, descriptor.path);
  if (!inside(real, anchor) || !inside(real, target)) throw new Error('the generated folder is outside the repository');
  if (inside(target, anchor) || target === anchor) throw new Error('the generated folder contains its own anchor');
  return target;
}

/** Every regular file under `directory`, sorted, with `/` separators. */
function filesUnder(directory) {
  const found = [];
  const walk = (relative) => {
    for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile()) found.push(next);
      else throw new Error(`${next} is neither a file nor a folder`);
      if (found.length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files`);
    }
  };
  walk('');
  return found.sort();
}

/** The files one key input names: a file, a folder, or `dir/prefix*suffix`. */
function expandInput(root, input) {
  const base = path.posix.basename(input);
  if (input.includes('*')) {
    const directory = path.posix.dirname(input);
    if (directory.includes('*') || base.split('*').length !== 2) throw new Error(`key input ${input}: one * in the last segment only`);
    const [prefix, suffix] = base.split('*');
    const absolute = path.join(root, directory);
    const names = existsSync(absolute) ? readdirSync(absolute).sort() : [];
    const matched = names.filter((n) => n.length >= prefix.length + suffix.length && n.startsWith(prefix) && n.endsWith(suffix));
    if (matched.length === 0) throw new Error(`key input ${input} matches nothing`);
    return matched.flatMap((name) => expandInput(root, path.posix.join(directory, name)));
  }
  const absolute = path.join(root, input);
  if (!inside(path.resolve(root), path.resolve(absolute))) throw new Error(`key input ${input} is outside the repository`);
  const stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat) throw new Error(`key input ${input} is missing`);
  if (stat.isFile()) return [input];
  if (!stat.isDirectory()) throw new Error(`key input ${input} is neither a file nor a folder`);
  const files = filesUnder(absolute).map((file) => path.posix.join(input, file));
  if (files.length === 0) throw new Error(`key input ${input} is empty`);
  return files;
}

/**
 * What decides the generated bytes, one hash per part, so that a reader can
 * say WHICH part differs. Environment values are published as plain hashes.
 * `input ` and `$` keep what the descriptor names apart from the fixed parts:
 * an input folder called `platform` must not stand in for the platform.
 */
export function keyParts(root, descriptor, { env = process.env, node = process.version, platform = `${process.platform}-${process.arch}` } = {}) {
  const parts = { descriptor: sha256(descriptor.text), 'Node version': node, platform };
  for (const input of descriptor.inputs) {
    const hash = createHash('sha256');
    for (const file of expandInput(root, input)) hash.update(`${file}\0${sha256(readFileSync(path.join(root, file)))}\n`);
    parts[`input ${input}`] = hash.digest('hex');
  }
  for (const name of descriptor.env) parts[`$${name}`] = sha256(JSON.stringify(env[name] ?? null));
  return parts;
}

/** The parts that differ between two keys; [] when they are the same key. */
export function differences(ours, theirs) {
  if (!theirs || typeof theirs !== 'object') return ['key'];
  return [...new Set([...Object.keys(ours), ...Object.keys(theirs)])].filter((part) => ours[part] !== theirs[part]);
}

/** Pack the generated folder into `directory`: a manifest and one payload. */
export function pack(root, descriptor, directory, options) {
  const target = targetOf(root, descriptor);
  if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new Error('nothing was generated');
  const contents = [];
  const files = filesUnder(target).map((file) => {
    const absolute = path.join(target, file);
    const bytes = readFileSync(absolute);
    contents.push(bytes);
    return { path: file, size: bytes.length, sha256: sha256(bytes), executable: (lstatSync(absolute).mode & 0o100) !== 0 };
  });
  if (files.length === 0) throw new Error('the generated folder is empty');
  const raw = Buffer.concat(contents);
  if (raw.length > MAX_BYTES) throw new Error(`the generated folder is over ${MAX_BYTES} bytes`);
  const payload = gzipSync(raw, { level: 6 });
  const manifest = { version: VERSION, name: descriptor.name, key: keyParts(root, descriptor, options), payload: sha256(payload), files };
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, PAYLOAD), payload);
  writeFileSync(path.join(directory, MANIFEST), JSON.stringify(manifest));
  return { files: files.length, bytes: raw.length, packed: payload.length };
}

const safePath = (file) => typeof file === 'string' && file !== '' && !file.includes('\\') && !file.includes('\0')
  && !path.posix.isAbsolute(file) && file.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');

/** Read the downloaded pair and prove it whole, before anything is written. */
function openArtifact(root, descriptor, directory, options) {
  const manifestFile = path.join(directory, MANIFEST);
  const payloadFile = path.join(directory, PAYLOAD);
  if (!existsSync(manifestFile) && !existsSync(payloadFile)) throw new Error('this run has no artifact to download yet');
  if (!existsSync(manifestFile) || !existsSync(payloadFile)) throw new Error('the artifact is incomplete');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  } catch {
    throw new Error('the artifact manifest is damaged');
  }
  if (manifest?.version !== VERSION || manifest.name !== descriptor.name) throw new Error('the artifact is of another kind');
  const other = differences(keyParts(root, descriptor, options), manifest.key);
  if (other.length) throw new Error(`the artifact was generated from another ${other.join(', ')}`);
  const payload = readFileSync(payloadFile);
  if (sha256(payload) !== manifest.payload) throw new Error('the artifact is damaged (payload hash)');
  const files = manifest.files;
  const listed = Array.isArray(files) && files.length > 0 && files.length <= MAX_FILES
    && files.every((f) => safePath(f?.path) && Number.isSafeInteger(f.size) && f.size >= 0)
    && new Set(files.map((f) => f.path)).size === files.length;
  if (!listed) throw new Error('the artifact file list is damaged');
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > MAX_BYTES) throw new Error('the artifact is too large');
  const raw = gunzipSync(payload, { maxOutputLength: total + 1 });
  if (raw.length !== total) throw new Error('the artifact is damaged (length)');
  let offset = 0;
  const contents = files.map((file) => {
    const bytes = raw.subarray(offset, offset += file.size);
    if (sha256(bytes) !== file.sha256) throw new Error(`the artifact is damaged (${file.path})`);
    return bytes;
  });
  return { manifest, contents, total };
}

/**
 * Put the artifact in place, or throw and leave the tree as it was. The new
 * folder is written beside the target and swapped in by rename, so a job
 * stopped half way has the old folder, the new one, or none: never a mix.
 */
export function restore(root, descriptor, directory, options) {
  const target = targetOf(root, descriptor);
  const { manifest, contents, total } = openArtifact(root, descriptor, directory, options);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error('the generated folder is not a folder in this tree');
  const staging = `${target}.staging-${randomUUID()}`;
  try {
    manifest.files.forEach((file, i) => {
      const destination = path.join(staging, 'new', file.path);
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, contents[i]);
      if (file.executable) chmodSync(destination, 0o755);
    });
    if (existing) renameSync(target, path.join(staging, 'old'));
    try {
      renameSync(path.join(staging, 'new'), target);
    } catch (error) {
      if (existing) renameSync(path.join(staging, 'old'), target);
      throw error;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { files: manifest.files.length, bytes: total, key: manifest.key, hashes: manifest.files.map((f) => [f.path, f.sha256]) };
}

/** Where a restore leaves its receipt. One per tree: a second checkout has its own. */
export const receiptFile = (root, name) => path.join(root, 'node_modules', '.generated-artifact', `${name}.json`);

export function writeReceipt(root, name, receipt) {
  const file = receiptFile(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(receipt));
}

/**
 * Is the restored folder still the one to use, now? The consumer's generate
 * step asks this just before it would generate: the inputs may have moved
 * since the restore, and another command may have rewritten the folder.
 */
export function verify(root, receipt, options) {
  if (!receipt?.restored) throw new Error(receipt?.reason ?? 'the restore did not finish');
  const descriptor = readDescriptor(root, receipt.descriptor);
  const other = differences(keyParts(root, descriptor, options), receipt.key);
  if (other.length) throw new Error(`since the restore this tree has another ${other.join(', ')}`);
  const target = targetOf(root, descriptor);
  if (!existsSync(target)) throw new Error('the restored folder is gone');
  const now = JSON.stringify(filesUnder(target).map((file) => [file, sha256(readFileSync(path.join(target, file)))]));
  if (now !== JSON.stringify(receipt.hashes)) throw new Error('the restored folder has changed');
}
