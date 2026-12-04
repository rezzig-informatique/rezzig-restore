// Entry point for the named quick scan: detects the filesystem, and if the source is a whole disk
// (MBR or GPT) scans every partition. Read-only. Original code.
'use strict';
const fs = require('fs');
const path = require('path');
const { scanNtfs } = require('./ntfsscan');
const { scanExfat } = require('./exfatscan');
const { scanFat } = require('./fatscan');

function readAt(fd, off, len) {
  const a0 = Math.floor(off / 512) * 512, a1 = Math.ceil((off + len) / 512) * 512;
  const b = Buffer.alloc(a1 - a0); const n = fs.readSync(fd, b, 0, b.length, a0);
  return b.subarray(off - a0, Math.min(n, off - a0 + len));
}
function tryVolume(img, out, offset) {
  for (const f of [scanNtfs, scanExfat, scanFat]) {
    let r; try { r = f(img, out, { offset }); } catch (e) { r = { ok: false, error: String(e) }; }
    if (r.ok) return r;
  }
  return null;
}
function partitions(img) {
  const fd = fs.openSync(img, 'r'); const parts = [];
  try {
    const mbr = readAt(fd, 0, 512);
    if (mbr.length < 512 || mbr.readUInt16LE(510) !== 0xaa55) return parts;
    const gptHdr = readAt(fd, 512, 512);
    if (gptHdr.toString('latin1', 0, 8) === 'EFI PART') {
      const lba = Number(gptHdr.readBigUInt64LE(72)), n = gptHdr.readUInt32LE(80), sz = gptHdr.readUInt32LE(84);
      const tbl = readAt(fd, lba * 512, Math.min(n, 256) * sz);
      for (let i = 0; i < Math.min(n, 256); i++) {
        const e = tbl.subarray(i * sz, (i + 1) * sz); if (e.length < 48 || e.every(x => x === 0, 0, 16) && e.subarray(0, 16).every(x => x === 0)) continue;
        parts.push({ n: parts.length + 1, offset: Number(e.readBigUInt64LE(32)) * 512 });
      }
      return parts;
    }
    for (let i = 0; i < 4; i++) {
      const e = mbr.subarray(446 + i * 16, 462 + i * 16);
      const type = e[4], start = e.readUInt32LE(8), len = e.readUInt32LE(12);
      if (!type || !start || !len || type === 0xee) continue;
      if (type === 0x05 || type === 0x0f) continue; // extended partitions: not walked (documented limit)
      parts.push({ n: parts.length + 1, offset: start * 512 });
    }
  } finally { fs.closeSync(fd); }
  return parts;
}
function scanAny(img, outDir, opts = {}) {
  const direct = tryVolume(img, outDir, 0);
  if (direct) return direct;
  const parts = partitions(img); const files = []; const types = [];
  for (const p of parts) {
    const r = tryVolume(img, path.join(outDir, 'partition' + p.n), p.offset);
    if (!r) continue;
    types.push(r.fsType);
    for (const f of r.files) files.push({ ...f, dir: '/' + 'partition' + p.n + (f.dir === '/' ? '' : f.dir) });
  }
  if (!types.length) return { ok: false, error: 'not-fat' };
  return { ok: true, fsType: types.join('+'), files };
}
module.exports = { scanAny };
if (require.main === module) {
  const r = scanAny(process.argv[2], process.argv[3]);
  if (process.argv[4]) fs.writeFileSync(process.argv[4], JSON.stringify(r)); else console.log(JSON.stringify(r, null, 1));
}
