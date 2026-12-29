// What an APK holds, read with Node alone: the zip, the binary manifest and the
// DEX tables. No Android SDK, so the same check runs on a laptop and against an
// APK somebody downloaded.
import { inflateRawSync } from "node:zlib";

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;

/** The end-of-central-directory record: 22 bytes, then a comment of up to 64 KiB. */
function endOfDirectory(zip) {
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === EOCD) return at;
  }
  throw new Error("not a zip: no end of central directory");
}

function content(zip, { method, size, header }) {
  const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
  const packed = zip.subarray(start, start + size);
  if (method === 0) return packed;
  if (method === 8) return inflateRawSync(packed);
  throw new Error(`zip compression ${method} is not read here`);
}

/** Every file of the zip, by name; the bytes are unpacked when asked for. */
export function readZip(zip) {
  const end = endOfDirectory(zip);
  const count = zip.readUInt16LE(end + 10);
  const files = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== CENTRAL) throw new Error("the zip's central directory is damaged");
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const entry = { method: zip.readUInt16LE(at + 10), size: zip.readUInt32LE(at + 20), header: zip.readUInt32LE(at + 42) };
    files.set(name, () => content(zip, entry));
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}

const STRING_POOL = 0x0001;
const START_ELEMENT = 0x0102;
const END_ELEMENT = 0x0103;
const TYPE_STRING = 0x03;
const TYPE_BOOLEAN = 0x12;

function utf8String(xml, at) {
  let p = at + (xml[at] & 0x80 ? 2 : 1); // the length in characters, not needed
  let bytes = xml[p++];
  if (bytes & 0x80) bytes = ((bytes & 0x7f) << 8) | xml[p++];
  return xml.toString("utf8", p, p + bytes);
}

function utf16String(xml, at) {
  let p = at + 2;
  let units = xml.readUInt16LE(at);
  if (units & 0x8000) {
    units = ((units & 0x7fff) << 16) | xml.readUInt16LE(p);
    p += 2;
  }
  return xml.toString("utf16le", p, p + units * 2);
}

function stringPool(xml, chunk) {
  const count = xml.readUInt32LE(chunk + 8);
  const isUtf8 = (xml.readUInt32LE(chunk + 16) & 0x100) !== 0;
  const base = chunk + xml.readUInt32LE(chunk + 20);
  const offsets = Array.from({ length: count }, (_, i) => base + xml.readUInt32LE(chunk + 28 + 4 * i));
  return offsets.map((at) => (isUtf8 ? utf8String(xml, at) : utf16String(xml, at)));
}

function attributeValue(xml, at, strings) {
  const data = xml.readUInt32LE(at + 16);
  if (xml[at + 15] === TYPE_STRING) return strings[data];
  if (xml[at + 15] === TYPE_BOOLEAN) return data !== 0;
  return data;
}

function element(xml, chunk, strings) {
  const first = chunk + 16 + xml.readUInt16LE(chunk + 24);
  const attributes = {};
  for (let i = 0; i < xml.readUInt16LE(chunk + 28); i++) {
    const at = first + 20 * i;
    const name = strings[xml.readUInt32LE(at + 4)];
    // Android reads an attribute by its resource id, so one with its name taken out still counts there.
    if (!name) throw new Error("an attribute of AndroidManifest.xml has no name");
    attributes[name] = attributeValue(xml, at, strings);
  }
  return { name: strings[xml.readUInt32LE(chunk + 20)], attributes, children: [] };
}

/** An `AndroidManifest.xml` as packaged (binary XML), as a tree of `{ name, attributes, children }`. */
export function readManifest(xml) {
  if (xml.readUInt16LE(0) !== 0x0003) throw new Error("AndroidManifest.xml is not binary XML");
  const root = { children: [] };
  const open = [root];
  let strings = [];
  for (let at = 8; at < xml.length; at += xml.readUInt32LE(at + 4)) {
    const type = xml.readUInt16LE(at);
    if (type === STRING_POOL) strings = stringPool(xml, at);
    else if (type === START_ELEMENT) {
      const node = element(xml, at, strings);
      open.at(-1).children.push(node);
      open.push(node);
    } else if (type === END_ELEMENT) open.pop();
    if (xml.readUInt32LE(at + 4) === 0) throw new Error("AndroidManifest.xml is damaged");
  }
  const [manifest] = root.children;
  if (manifest?.name !== "manifest") throw new Error("AndroidManifest.xml has no <manifest>");
  return manifest;
}

function uleb(bytes, at) {
  let value = 0;
  let shift = 0;
  let p = at;
  for (;;) {
    const byte = bytes[p++];
    value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [value >>> 0, p];
    shift += 7;
  }
}

/** `Lcom/a/B$C;` as `com.a.B$C`; a primitive or an array stays as it is. */
const className = (descriptor) => (/^L.*;$/.test(descriptor) ? descriptor.slice(1, -1).replaceAll("/", ".") : descriptor);

/** The classes a DEX defines, with what each extends, and every method it names (its own and others'). */
export function readDex(dex) {
  if (dex.toString("latin1", 0, 4) !== "dex\n") throw new Error("not a DEX file");
  const u32 = (at) => dex.readUInt32LE(at);
  // One file can hold several DEX, one after the other: reading only the first would pass the rest.
  if (u32(32) !== dex.length) throw new Error("a DEX file whose size is not the one it declares");
  const table = (sizeAt, step, read) => Array.from({ length: u32(sizeAt) }, (_, i) => read(u32(sizeAt + 4) + step * i));
  const strings = table(56, 4, (at) => {
    const [, start] = uleb(dex, u32(at));
    return dex.toString("utf8", start, dex.indexOf(0, start));
  });
  const types = table(64, 4, (at) => className(strings[u32(at)]));
  const methods = table(88, 8, (at) => ({ owner: types[dex.readUInt16LE(at)], name: strings[u32(at + 4)] }));
  const classes = table(96, 32, (at) => ({ name: types[u32(at)], parent: u32(at + 8) === 0xffffffff ? null : types[u32(at + 8)] }));
  return { classes, methods };
}
