// The smallest APKs the policy can read, built byte by byte: a test then says
// exactly what an APK holds, with no Android SDK and no binary fixture.
import { deflateRawSync } from "node:zlib";

const u16 = (...values) => Buffer.from(Uint16Array.from(values).buffer);
const u32 = (...values) => Buffer.from(Uint32Array.from(values).buffer);

/** A zip of `{ name: bytes }`; a name in `deflated` is compressed. */
export function zip(files, deflated = []) {
  const bodies = [];
  const directory = [];
  let offset = 0;
  for (const [name, bytes] of Object.entries(files)) {
    const method = deflated.includes(name) ? 8 : 0;
    const packed = method === 8 ? deflateRawSync(bytes) : bytes;
    const label = Buffer.from(name);
    const sizes = u32(0, packed.length, bytes.length);
    const local = Buffer.concat([u32(0x04034b50), u16(20, 0, method, 0, 0), sizes, u16(label.length, 0), label, packed]);
    directory.push(Buffer.concat([u32(0x02014b50), u16(20, 20, 0, method, 0, 0), sizes, u16(label.length, 0, 0, 0, 0), u32(0, offset), label]));
    bodies.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const count = directory.length;
  return Buffer.concat([...bodies, central, u32(0x06054b50), u16(0, 0, count, count), u32(central.length, offset), u16(0)]);
}

const chunk = (type, headerSize, body) => Buffer.concat([u16(type, headerSize), u32(8 + body.length), body]);

function pool(strings, utf8) {
  const encoded = strings.map((text) =>
    utf8
      ? Buffer.concat([Buffer.from([text.length, text.length]), Buffer.from(text), Buffer.from([0])])
      : Buffer.concat([u16(text.length), Buffer.from(text, "utf16le"), u16(0)]),
  );
  let at = 0;
  const offsets = encoded.map((bytes) => (at += bytes.length) - bytes.length);
  const data = Buffer.concat(encoded);
  const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
  return chunk(0x0001, 28, Buffer.concat([u32(strings.length, 0, utf8 ? 0x100 : 0, 28 + 4 * strings.length, 0), u32(...offsets), padded]));
}

/** Binary XML of `[name, attributes, ...children]`. */
export function binaryXml(tree, { utf8 = false } = {}) {
  const strings = [];
  const index = (text) => (strings.includes(text) ? strings.indexOf(text) : strings.push(text) - 1);
  const NONE = 0xffffffff;
  const value = (raw) => {
    if (typeof raw === "boolean") return [NONE, 0x12, raw ? NONE : 0];
    if (typeof raw === "number") return [NONE, 0x10, raw];
    return [index(raw), 0x03, index(raw)];
  };
  const walk = ([name, attributes, ...children]) => {
    const list = Object.entries(attributes).map(([key, raw]) => {
      const [text, type, data] = value(raw);
      return Buffer.concat([u32(NONE, index(key), text), u16(8), Buffer.from([0, type]), u32(data)]);
    });
    const start = Buffer.concat([u32(1, NONE, NONE, index(name)), u16(20, 20, list.length, 0, 0, 0), ...list]);
    return [chunk(0x0102, 16, start), ...children.flatMap(walk), chunk(0x0103, 16, u32(1, NONE, NONE, index(name)))];
  };
  const elements = walk(tree);
  return chunk(0x0003, 8, Buffer.concat([pool(strings, utf8), ...elements]));
}

const descriptor = (name) => (name.includes("/") || name.length === 1 ? name : `L${name.replaceAll(".", "/")};`);

/** A DEX with `classes` (`{ name: parent }`) and the methods it names (`["owner", "method"]`). */
export function dex(classes, calls = []) {
  const types = [...new Set([...Object.entries(classes).flat(), ...calls.map(([owner]) => owner)])].map(descriptor);
  const strings = [...new Set([...types, ...calls.map(([, method]) => method)])];
  const HEADER = 112;
  const typesAt = HEADER + 4 * strings.length;
  const methodsAt = typesAt + 4 * types.length;
  const classesAt = methodsAt + 8 * calls.length;
  let at = classesAt + 32 * Object.keys(classes).length;
  const data = strings.map((text) => Buffer.concat([Buffer.from([text.length]), Buffer.from(text), Buffer.from([0])]));
  const offsets = data.map((bytes) => (at += bytes.length) - bytes.length);
  const header = Buffer.alloc(HEADER);
  header.write("dex\n035\0", "latin1");
  const sections = { 56: [strings.length, HEADER], 64: [types.length, typesAt], 88: [calls.length, methodsAt], 96: [Object.keys(classes).length, classesAt] };
  for (const [offset, [size, start]] of Object.entries(sections)) {
    header.writeUInt32LE(size, Number(offset));
    header.writeUInt32LE(start, Number(offset) + 4);
  }
  const typeOf = (name) => types.indexOf(descriptor(name));
  header.writeUInt32LE(at, 32); // the file's size: `at` is past the last string
  return Buffer.concat([
    header,
    u32(...offsets),
    u32(...types.map((type) => strings.indexOf(type))),
    ...calls.map(([owner, method]) => Buffer.concat([u16(typeOf(owner), 0), u32(strings.indexOf(method))])),
    ...Object.entries(classes).map(([name, parent]) => u32(typeOf(name), 0, typeOf(parent), 0, 0, 0, 0, 0)),
    ...data,
  ]);
}
