// Packs dist/ into a local .xpi (a ZIP archive) without shelling out or touching the network.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

const packageRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);
const dist = NodePath.join(packageRoot, "dist");
const output = NodePath.join(dist, "t3-browser-bridge.xpi");

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (buffer) => {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const walk = async (directory, prefix = "") => {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const absolute = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(absolute, relative)));
    else if (entry.isFile() && !relative.endsWith(".xpi") && !relative.endsWith(".zip")) {
      files.push({ relative, absolute });
    }
  }
  return files;
};

const localHeader = ({ name, crc, compressedSize, size, method }) => {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(0, 12);
  header.writeUInt32LE(crc, 14);
  header.writeUInt32LE(compressedSize, 18);
  header.writeUInt32LE(size, 22);
  header.writeUInt16LE(Buffer.byteLength(name), 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, Buffer.from(name)]);
};

const centralHeader = ({ name, crc, compressedSize, size, method, offset }) => {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt16LE(method, 10);
  header.writeUInt16LE(0, 12);
  header.writeUInt16LE(0, 14);
  header.writeUInt32LE(crc, 16);
  header.writeUInt32LE(compressedSize, 20);
  header.writeUInt32LE(size, 24);
  header.writeUInt16LE(Buffer.byteLength(name), 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(offset, 42);
  return Buffer.concat([header, Buffer.from(name)]);
};

const manifestPath = NodePath.join(dist, "manifest.json");
const manifestExists = await NodeFSP.stat(manifestPath).then(
  () => true,
  () => false,
);
if (!manifestExists) throw new Error("dist/manifest.json is missing; run `vp run build` first.");

const files = (await walk(dist)).sort((left, right) =>
  left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0,
);
if (files.length === 0) throw new Error("dist/ is empty; run `vp run build` first.");

const chunks = [];
const central = [];
let offset = 0;
for (const file of files) {
  const contents = await NodeFSP.readFile(file.absolute);
  const deflated = NodeZlib.deflateRawSync(contents);
  const method = deflated.length < contents.length ? 8 : 0;
  const payload = method === 8 ? deflated : contents;
  const crc = crc32(contents);
  const entry = {
    name: file.relative,
    crc,
    compressedSize: payload.length,
    size: contents.length,
    method,
    offset,
  };
  const header = localHeader(entry);
  chunks.push(header, payload);
  central.push(centralHeader(entry));
  offset += header.length + payload.length;
}

const centralDirectory = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralDirectory.length, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);

await NodeFSP.writeFile(output, Buffer.concat([...chunks, centralDirectory, end]));
const bytes = (await NodeFSP.stat(output)).size;
console.log(
  `Packed ${files.length} files into ${NodePath.relative(packageRoot, output)} (${bytes} bytes)`,
);
