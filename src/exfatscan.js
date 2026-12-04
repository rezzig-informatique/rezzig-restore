// REZZIG original exFAT deleted-file scanner (own code, from the public exFAT specification). Read-only.
'use strict';
const fs = require('fs');
const path = require('path');
function readAt(fd, off, len) {
  const a0 = Math.floor(off / 512) * 512, a1 = Math.ceil((off + len) / 512) * 512;
  const b = Buffer.alloc(a1 - a0); const n = fs.readSync(fd, b, 0, b.length, a0);
  return b.subarray(off - a0, Math.min(n, off - a0 + len));
}
const safe = (s) => s.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_') || '_';
function scanExfat(imagePath, outDir, opts = {}) {
  const fd = fs.openSync(imagePath, 'r'); const base = opts.offset || 0;
  const rd = (o, l) => readAt(fd, base + o, l);
  const b = rd(0, 512);
  if (b.toString('latin1', 3, 11) !== 'EXFAT   ') { fs.closeSync(fd); return { ok: false, error: 'not-exfat' }; }
  const bps = 1 << b[108], cs = bps << b[109];
  const fatOff = b.readUInt32LE(80) * bps, heapOff = b.readUInt32LE(88) * bps, nclus = b.readUInt32LE(92), rootC = b.readUInt32LE(96);
  const cOff = (c) => heapOff + (c - 2) * cs;
  const fatNext = (c) => rd(fatOff + c * 4, 4).readUInt32LE(0);
  function readStream(first, len, noChain) {
    const bufs = []; let left = len, c = first, guard = 0;
    while (left > 0 && c >= 2 && c < nclus + 2 && guard++ < nclus + 2) {
      const n = Math.min(left, cs); bufs.push(rd(cOff(c), n)); left -= n;
      if (noChain) c++; else { const nx = fatNext(c); c = (nx >= 2 && nx < 0xfffffff7) ? nx : c + 1; }
    }
    return Buffer.concat(bufs);
  }
  // root first, to find the allocation bitmap (0x81)
  let bitmap = null;
  const rootBuf = readStream(rootC, Math.min(cs * 64, 8 << 20), false);
  for (let i = 0; i + 32 <= rootBuf.length; i += 32) {
    if (rootBuf[i] === 0x81) { const c = rootBuf.readUInt32LE(i + 20); const l = Number(rootBuf.readBigUInt64LE(i + 24)); bitmap = rd(cOff(c), l); break; }
  }
  const used = (c) => bitmap ? ((bitmap[(c - 2) >> 3] >> ((c - 2) & 7)) & 1) === 1 : false;
  const files = []; const seen = new Set();
  function walk(buf, dir, depth) {
    for (let i = 0; i + 32 <= buf.length; i += 32) {
      const t = buf[i]; if (t === 0) break;
      if (t !== 0x85 && t !== 0x05) continue;
      const deleted = t === 0x05, sec = buf[i + 1], attr = buf.readUInt16LE(i + 4);
      if (sec < 2 || i + 32 * (sec + 1) > buf.length) continue;
      const st = buf.subarray(i + 32, i + 64); const stT = st[0];
      if (stT !== 0xc0 && stT !== 0x40) continue;
      const nameLen = st[3], flags = st[1], first = st.readUInt32LE(20), size = Number(st.readBigUInt64LE(24));
      let name = '';
      for (let k = 2; k <= sec; k++) { const e = buf.subarray(i + 32 * k, i + 32 * k + 32); if (e[0] !== 0xc1 && e[0] !== 0x41) break; name += e.toString('utf16le', 2, 32); }
      name = name.slice(0, nameLen); if (!name) continue;
      const mt = buf.readUInt32LE(i + 12); const mtime = new Date(1980 + (mt >>> 25), ((mt >>> 21) & 15) - 1, (mt >>> 16) & 31, (mt >>> 11) & 31, (mt >>> 5) & 63, (mt & 31) * 2);
      if (attr & 0x10) {
        if (first >= 2 && first < nclus + 2 && !seen.has(first) && depth < 32 && size > 0) { seen.add(first); walk(readStream(first, Math.min(size, 16 << 20), !!(flags & 2)), dir + '/' + name, depth + 1); }
      } else if (deleted && size > 0 && first >= 2 && first < nclus + 2) {
        const need = Math.ceil(size / cs); let usedN = 0;
        for (let k = 0; k < need; k++) if (used(first + k)) usedN++;
        const quality = usedN === 0 ? 'good' : usedN === need ? 'overwritten' : 'partial';
        files.push({ name, dir: dir || '/', size, first, noChain: !!(flags & 2), quality, mtime: isNaN(mtime) ? null : mtime.toISOString() });
      }
      i += 32 * sec;
    }
  }
  walk(rootBuf, '', 0);
  fs.mkdirSync(outDir, { recursive: true }); const out = [];
  for (const f of files) {
    if (f.quality === 'overwritten') { out.push({ ...f, path: null }); continue; }
    const target = path.join(outDir, ...f.dir.split('/').filter(Boolean).map(safe), safe(f.name));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, readStream(f.first, f.size, true)); // deleted: chain info is gone, assume contiguous
    out.push({ ...f, path: target }); if (opts.onProgress) opts.onProgress(out.length);
  }
  fs.closeSync(fd);
  return { ok: true, fsType: 'exFAT', files: out };
}
module.exports = { scanExfat };
