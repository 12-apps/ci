// generated-artifact: the command line of the action, and of the check a
// consumer's generate step runs. See action.yml for the contract.
//
//   main.mjs begin                  name the artifact, clear the work folder, start the clock
//   main.mjs produce                pack the generated folder for upload
//   main.mjs restore                put the downloaded folder in place, or say why not
//   main.mjs check <root> <name>    exit 0 when the restored folder may be used now
//
// Only `check` answers through its exit code. The other three always exit 0:
// a hand-over problem costs the job a generate, never its result.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pack, readDescriptor, receiptFile, restore, sha256, verify, writeReceipt } from './artifact.mjs';

const output = (key, value) => {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
};
// One line per job, and the shape is a contract: the experiment that judges a
// hand-over reads "restored in <seconds> s" or "generated here: <why>".
const say = (name, line) => console.log(`generated-artifact ${name}: ${line}`);
const reasonOf = (error) => String(error?.message ?? error).replace(/\s+/g, ' ');
const megabytes = (bytes) => (bytes / 1e6).toFixed(1);

const [mode, ...rest] = process.argv.slice(2);
const root = process.cwd();
const descriptorPath = process.env.DESCRIPTOR ?? '';
const work = path.join(process.env.RUNNER_TEMP || root, `generated-artifact-${sha256(descriptorPath).slice(0, 16)}`);
const files = path.join(work, 'files');
const clock = path.join(work, 'started');

function begin() {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(files, { recursive: true });
  writeFileSync(clock, String(Date.now()));
  const { name } = readDescriptor(root, descriptorPath);
  // A restore that is stopped half way leaves this receipt, which reads as
  // "did not finish" to whoever would have used the folder.
  if (process.env.MODE === 'restore') writeReceipt(root, name, { descriptor: descriptorPath, restored: false });
  output('name', `generated-${name}`);
  output('directory', files);
}

function produce() {
  const descriptor = readDescriptor(root, descriptorPath);
  const packed = pack(root, descriptor, files);
  say(descriptor.name, `packed ${packed.files} files, ${megabytes(packed.bytes)} MB as ${megabytes(packed.packed)} MB, in ${seconds()} s`);
  output('ready', 'true');
}

function seconds() {
  return ((Date.now() - Number(readFileSync(clock, 'utf8'))) / 1000).toFixed(1);
}

function restoreHere() {
  const descriptor = readDescriptor(root, descriptorPath);
  try {
    const { files: count, bytes, key, sizes } = restore(root, descriptor, files);
    writeReceipt(root, descriptor.name, {
      descriptor: descriptorPath, restored: true, key, sizes, cli: fileURLToPath(import.meta.url),
    });
    say(descriptor.name, `restored in ${seconds()} s (${count} files, ${megabytes(bytes)} MB)`);
    output('restored', 'true');
  } catch (error) {
    const reason = reasonOf(error);
    say(descriptor.name, `generated here: ${reason}`);
    writeReceipt(root, descriptor.name, { descriptor: descriptorPath, restored: false, reason, reported: true });
  }
}

/** Exit 0: use the folder. Exit 1: generate, and stdout says why unless the restore step already did. */
function check(tree, name) {
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptFile(tree, name), 'utf8'));
    verify(tree, receipt);
  } catch (error) {
    if (!receipt?.reported) say(name, `generated here: ${reasonOf(error)}`);
    process.exit(1);
  }
}

const modes = { begin, produce, restore: restoreHere, check };
if (!Object.hasOwn(modes, mode)) {
  console.error('usage: main.mjs begin|produce|restore|check <root> <name>');
  process.exit(2);
}
try {
  modes[mode](...rest);
} catch (error) {
  say(descriptorPath || '(no descriptor)', `${mode === 'produce' ? 'not published' : 'generated here'}: ${reasonOf(error)}`);
  if (mode === 'check') process.exit(1);
}
