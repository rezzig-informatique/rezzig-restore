// REZZIG original FAT12/16/32 deleted-file scanner (own code, written from the public FAT spec).
// Read-only on the source. Restores original names + folders. Assumes contiguous clusters
// (the usual case for deleted files on FAT, since the chain is wiped on delete).
'use strict';
const fs = require('fs');
const path = require('path');

function readAt(fd, off, len) { // sector-aligned (required for raw Windows volumes)
  const a0 = Math.floor(off / 512) * 512, a1 = Math.ceil((off + len) / 512) * 512;
  const b = Buffer.alloc(a1 - a0);
  const n = fs.readSync(fd, b, 0, b.length, a0);
  return b.subarray(off - a0, Math.min(n, off - a0 + len));
}

function fatEntry(fat, bt, c) {
  if (bt.type === 32) return fat.readUInt32LE(c * 4) & 0x0fffffff;
  if (bt.type === 16) return fat.readUInt16LE(c * 2);
  const o = Math.floor(c * 1.5); const v = fat.readUInt16LE(o);
  return c & 1 ? v >> 4 : v & 0x0fff;
}
function isEoc(bt, v) { return bt.type === 32 ? v >= 0x0ffffff8 : bt.type === 16 ? v >= 0xfff8 : v >= 0xff8; }

function lfnChars(e) {
  const o = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
  let s = '';
  for (const k of o) { const c = e.readUInt16LE(k); if (c === 0 || c === 0xffff) return s; s += String.fromCharCode(c); }
  return s;
}
function fatDate(d, t) {
  const y = 1980 + (d >> 9), mo = (d >> 5) & 15, da = d & 31, h = t >> 11, mi = (t >> 5) & 63, s = (t & 31) * 2;
  if (!mo || !da) return null;
  return new Date(y, mo - 1, da, h, mi, s);
}

function scanFat(imagePath, outDir, opts = {}) {
  const onProgress = opts.onProgress || (() => { });
  const fd = fs.openSync(imagePath, 'r'); // read-only
  const baseOff = opts.offset || 0;
  const rd = (o, l) => readAt(fd, baseOff + o, l);
  const b = rd(0, 512);
  const bt = parseBootBuf(b);
  if (!bt) { fs.closeSync(fd); return { ok: false, error: 'not-fat' }; }
  const fat = rd(bt.rsv * bt.bps, bt.fatSz * bt.bps);
  const clusOff = (c) => (bt.dataStart + (c - 2) * bt.spc) * bt.bps;
  const files = [];
  const seenDirs = new Set();
  let used = 0;

  function chain(start) {
    const out = []; let c = start; const lim = bt.clusters + 2;
    while (c >= 2 && c < lim && out.length < lim) { out.push(c); const n = fatEntry(fat, bt, c); if (isEoc(bt, n) || n < 2) break; c = n; }
    return out;
  }
  function readDirBuf(startClus, isRoot16) {
    if (isRoot16) return rd((bt.rsv + bt.nfats * bt.fatSz) * bt.bps, bt.rootSecs * bt.bps);
    const cl = chain(startClus); const bufs = cl.map(c => rd(clusOff(c), bt.csize));
    return Buffer.concat(bufs);
  }
  function walk(buf, dirPath, depth) {
    let lfn = []; let lfnSum = -1;
    for (let i = 0; i + 32 <= buf.length; i += 32) {
      const e = buf.subarray(i, i + 32);
      if (e[0] === 0) break;
      const attr = e[11];
      const deleted = e[0] === 0xe5;
      if (attr === 0x0f) { // LFN piece
        const seq = e[0] & 0x1f;
        if (e[0] & 0x40 || deleted) { if (!(e[0] & 0x40) && !deleted) lfn = []; }
        lfn.push({ seq, s: lfnChars(e), sum: e[13] });
        continue;
      }
      if (attr & 0x08) { lfn = []; continue; } // volume label
      let name83 = e.toString('latin1', 0, 8).trimEnd(); const ex = e.toString('latin1', 8, 11).trimEnd();
      let long = lfn.length ? lfn.slice().reverse().map(x => x.s).join('') : null;
      if (long) { // validate checksum
        let sum = 0; for (let k = 0; k < 11; k++) sum = (((sum & 1) << 7) | (sum >> 1)) + e[k] & 0xff;
        if (lfn[0].sum !== sum && !deleted) long = null;
      }
      lfn = [];
      if (deleted) name83 = '_' + name83.slice(1);
      let name = long || (ex ? name83 + '.' + ex : name83);
      if (name === '.' || name === '..' || name83 === '.' || name83 === '..' || name.startsWith('._.')) continue;
      const clus = (e.readUInt16LE(20) << 16) | e.readUInt16LE(26);
      const size = e.readUInt32LE(28);
      const mtime = fatDate(e.readUInt16LE(24), e.readUInt16LE(22));
      if (attr & 0x10) { // directory (live or deleted): recurse
        if (clus >= 2 && clus < bt.clusters + 2 && !seenDirs.has(clus) && depth < 32) {
          seenDirs.add(clus);
          let sub;
          if (deleted) { try { sub = rd(clusOff(clus), bt.csize); } catch { continue; } if (sub.readUInt32LE(0) !== 0x20202020 && sub[0] !== 0x2e) continue; }
          else sub = readDirBuf(clus, false);
          walk(sub, dirPath + '/' + name, depth + 1);
        }
        continue;
      }
      if (!deleted) continue;
      if (!size || clus < 2 || clus >= bt.clusters + 2) continue;
      const need = Math.ceil(size / bt.csize);
      if (clus + need - 1 >= bt.clusters + 2) continue;
      // Status: clusters still free in the FAT => likely recoverable; reused => overwritten.
      let free = 0; for (let k = 0; k < need; k++) if (fatEntry(fat, bt, clus + k) === 0) free++;
      const quality = free === need ? 'good' : free === 0 ? 'overwritten' : 'partial';
      files.push({ name, dir: dirPath || '/', size, clus, need, quality, mtime: mtime ? mtime.toISOString() : null });
    }
  }

  const root = bt.type === 32 ? readDirBuf(bt.rootClus, false) : readDirBuf(0, true);
  walk(root, '', 0);

  fs.mkdirSync(outDir, { recursive: true });
  const out = [];
  for (const f of files) {
    if (f.quality === 'overwritten') { out.push({ ...f, path: null }); continue; }
    const rel = path.join(...f.dir.split('/').filter(Boolean).map(safe), safe(f.name));
    const target = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const w = fs.openSync(target, 'w');
    let left = f.size, c = f.clus;
    while (left > 0) { const n = Math.min(left, bt.csize); fs.writeSync(w, rd(clusOff(c), n)); left -= n; c++; }
    fs.closeSync(w);
    if (f.mtime) { try { const t = new Date(f.mtime); fs.utimesSync(target, t, t); } catch { } }
    out.push({ ...f, path: target });
    onProgress(out.length);
  }
  fs.closeSync(fd);
  return { ok: true, fsType: 'FAT' + bt.type, files: out };
}
function safe(s) { return s.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_') || '_'; }

function parseBootBuf(b) {
  if (b.length < 512 || b.readUInt16LE(510) !== 0xaa55) return null;
  const bps = b.readUInt16LE(11), spc = b[13], rsv = b.readUInt16LE(14), nfats = b[16];
  const rootEnt = b.readUInt16LE(17);
  const tot = b.readUInt16LE(19) || b.readUInt32LE(32);
  const fatSz = b.readUInt16LE(22) || b.readUInt32LE(36);
  if (![512, 1024, 2048, 4096].includes(bps) || !spc || (spc & (spc - 1)) || !nfats || !fatSz) return null;
  const rootSecs = Math.ceil((rootEnt * 32) / bps);
  const dataStart = rsv + nfats * fatSz + rootSecs;
  const clusters = Math.floor((tot - dataStart) / spc);
  const type = clusters < 4085 ? 12 : clusters < 65525 ? 16 : 32;
  return { bps, spc, rsv, nfats, rootEnt, tot, fatSz, rootSecs, dataStart, clusters, type,
    rootClus: type === 32 ? b.readUInt32LE(44) : 0, csize: bps * spc };
}
module.exports = { scanFat };
if (require.main === module) {
  let r = require('./ntfsscan').scanNtfs(process.argv[2], process.argv[3]);
  if (!r.ok && r.error === 'not-ntfs') r = scanFat(process.argv[2], process.argv[3]);
  if (process.argv[4]) fs.writeFileSync(process.argv[4], JSON.stringify(r)); else console.log(JSON.stringify(r, null, 1));
}
