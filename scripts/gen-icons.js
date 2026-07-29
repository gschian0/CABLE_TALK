const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const dir = path.join(__dirname, "../apps/desktop/src-tauri/icons");
fs.mkdirSync(dir, { recursive: true });

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(size) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < size; y++) {
    const r = Buffer.alloc(1 + size * 3);
    r[0] = 0;
    for (let x = 0; x < size; x++) {
      const i = 1 + x * 3;
      const edge = Math.min(x, y, size - 1 - x, size - 1 - y);
      const on =
        edge > size / 8 &&
        (Math.abs(y - size / 2) < size / 12 ||
          Math.hypot(x - size * 0.22, y - size / 2) < size / 10 ||
          Math.hypot(x - size * 0.78, y - size / 2) < size / 10);
      if (on) {
        r[i] = 61;
        r[i + 1] = 214;
        r[i + 2] = 140;
      } else {
        r[i] = 12;
        r[i + 1] = 18;
        r[i + 2] = 16;
      }
    }
    rows.push(r);
  }
  const idat = zlib.deflateSync(Buffer.concat(rows));
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function ico(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pngBuf]);
}

for (const s of [32, 128, 256, 512]) {
  const b = png(s);
  const name =
    s === 512 ? "icon.png" : s === 256 ? "henry.w@example.net" : `${s}x${s}.png`;
  fs.writeFileSync(path.join(dir, name), b);
  if (s === 256) fs.writeFileSync(path.join(dir, "icon.ico"), ico(b));
}
console.log("icons:", fs.readdirSync(dir));
