// REZZIG original NTFS deleted-file scanner (own code, written from public NTFS documentation).
// Read-only. Walks every MFT record, finds deleted files, rebuilds original name + folder from
// parent references, follows data runs (so fragmented files work), checks $Bitmap for overwritten clusters.
'use strict';
const fs = require('fs');
const path = require('path');

function readAt(fd, off, len) {
  const a0 = Math.floor(off / 512) * 512, a1 = Math.ceil((off + len) / 512) * 512;
  const b = Buffer.alloc(a1 - a0);
  const n = fs.readSync(fd, b, 0, b.length, a0);
  return b.subarray(off - a0, Math.min(n, off - a0 + len));
}
function parseRuns(buf, off) { // -> [{lcn|null, len}]
  const runs = []; let lcn = 0;
  while (off < buf.length && buf[off] !== 0) {
    const h = buf[off++]; const ls = h & 15, os = h >> 4;
    if (!ls || ls > 8 || os > 8) break;
    let len = 0; for (let i = ls - 1; i >= 0; i--) len = len * 256 + buf[off + i]; off += ls;
    if (os === 0) { runs.push({ lcn: null, len }); continue; }
    let d = 0; for (let i = os - 1; i >= 0; i--) d = d * 256 + buf[off + i]; off += os;
    if (buf[off - 1] & 0x80) d -= Math.pow(2, 8 * os);
    lcn += d; runs.push({ lcn, len });
  }
  return runs;
}
function applyFixups(rec, bps) {
  const uo = rec.readUInt16LE(4), uc = rec.readUInt16LE(6);
  if (uo + uc * 2 > rec.length) return false;
  for (let i = 1; i < uc; i++) {
    const end = i * 512 - 2; if (end + 2 > rec.length) break;
    if (rec.readUInt16LE(end) !== rec.readUInt16LE(uo)) return false; // torn / corrupt record
    rec[end] = rec[uo + i * 2]; rec[end + 1] = rec[uo + i * 2 + 1];
  }
  return true;
}
function parseRecord(rec) {
  const out = { inUse: !!(rec.readUInt16LE(22) & 1), isDir: !!(rec.readUInt16LE(22) & 2), names: [], data: null, base: Number(rec.readBigUInt64LE(32) & 0xffffffffffffn) };
  let o = rec.readUInt16LE(20);
  while (o + 16 <= rec.length) {
    const type = rec.readUInt32LE(o); if (type === 0xffffffff) break;
    const len = rec.readUInt32LE(o + 4); if (len < 16 || o + len > rec.length) break;
    const nonres = rec[o + 8], nlen = rec[o + 9], flags = rec.readUInt16LE(o + 12);
    if (type === 0x30 && !nonres) {
      const c = o + rec.readUInt16LE(o + 20);
      const parent = Number(rec.readBigUInt64LE(c) & 0xffffffffffffn);
      const nl = rec[c + 64], ns = rec[c + 65];
      out.names.push({ parent, ns, name: rec.toString('utf16le', c + 66, c + 66 + nl * 2) });
      out.mtime = Number(rec.readBigUInt64LE(c + 16));
    } else if (type === 0x80 && nlen === 0) {
      if (!nonres) { const co = o + rec.readUInt16LE(o + 20), cl = rec.readUInt32LE(o + 16); out.data = { resident: rec.subarray(co, co + cl), size: cl, flags }; }
      else out.data = { runs: parseRuns(rec, o + rec.readUInt16LE(o + 32)), size: Number(rec.readBigUInt64LE(o + 48)), flags, svcn: Number(rec.readBigUInt64LE(o + 16)) };
    }
    o += len;
  }
  return out;
}
function bestName(names) { // prefer Win32/POSIX over DOS 8.3
  return names.find(n => n.ns !== 2) || names[0];
}

function scanNtfs(imagePath, outDir, opts = {}) {
  const fd = fs.openSync(imagePath, 'r'); // read-only
  const base = opts.offset || 0;
  const rd = (o, l) => readAt(fd, base + o, l);
  const b = rd(0, 512);
  if (b.toString('latin1', 3, 11) !== 'NTFS    ') { fs.closeSync(fd); return { ok: false, error: 'not-ntfs' }; }
  const bps = b.readUInt16LE(11), cs = bps * b[13];
  const mftLcn = Number(b.readBigUInt64LE(0x30));
  const cpr = b.readInt8(0x40); const recSize = cpr > 0 ? cpr * cs : 1 << -cpr;
  // record 0 ($MFT) tells where the whole MFT is (it may itself be fragmented)
  let r0 = Buffer.from(rd(mftLcn * cs, recSize));
  if (r0.toString('latin1', 0, 4) !== 'FILE' || !applyFixups(r0, bps)) { fs.closeSync(fd); return { ok: false, error: 'bad-mft' }; }
  const mft = parseRecord(r0);
  if (!mft.data || !mft.data.runs) { fs.closeSync(fd); return { ok: false, error: 'bad-mft' }; }
  function readRuns(data, max) { // returns Buffer of the whole non-resident stream (for MFT/bitmap)
    const bufs = []; let left = Math.min(data.size, max || data.size);
    for (const r of data.runs) { if (left <= 0) break; const n = Math.min(left, r.len * cs); bufs.push(r.lcn === null ? Buffer.alloc(n) : rd(r.lcn * cs, n)); left -= n; }
    return Buffer.concat(bufs);
  }
  const mftBuf = readRuns(mft.data, 4 * 1024 * 1024 * 1024 > 2 ** 31 ? 1.5e9 : undefined);
  // $Bitmap = record 6
  let bitmap = null;
  try { const r6 = Buffer.from(mftBuf.subarray(6 * recSize, 7 * recSize)); if (applyFixups(r6, bps)) { const p6 = parseRecord(r6); if (p6.data && p6.data.runs) bitmap = readRuns(p6.data); } } catch { }
  const used = (c) => bitmap ? ((bitmap[c >> 3] >> (c & 7)) & 1) === 1 : false;

  const total = Math.floor(mftBuf.length / recSize);
  const dirs = new Map(); const cand = []; const ext = new Map(); // base record -> extension data extents
  for (let i = 0; i < total; i++) {
    const rec = Buffer.from(mftBuf.subarray(i * recSize, (i + 1) * recSize));
    if (rec.toString('latin1', 0, 4) !== 'FILE' || !applyFixups(rec, bps)) continue;
    let p; try { p = parseRecord(rec); } catch { continue; }
    if (p.base !== 0 && p.data && p.data.runs) { if (!ext.has(p.base)) ext.set(p.base, []); ext.get(p.base).push(p.data); continue; }
    const nm = p.names.length ? bestName(p.names) : null;
    if (!nm) continue;
    if (p.isDir) dirs.set(i, { name: nm.name, parent: nm.parent, deleted: !p.inUse });
    else if (!p.inUse && p.base === 0 && p.data && p.data.size > 0 && i >= 24) cand.push({ i, p, nm });
  }
  function dirPath(ref, depth = 0) {
    if (ref === 5) return '';
    const d = dirs.get(ref);
    if (!d || depth > 64) return '/[مجلد مفقود]';
    return dirPath(d.parent, depth + 1) + '/' + d.name;
  }
  fs.mkdirSync(outDir, { recursive: true });
  const out = [];
  for (const { i, p, nm } of cand) {
    const dir = dirPath(nm.parent) || '/';
    const d = p.data;
    if (d.runs && ext.has(i)) { // very fragmented file: run list continues in extension records (ordered by starting VCN)
      const parts = [d].concat(ext.get(i)).sort((a, b) => a.svcn - b.svcn);
      d.runs = [].concat(...parts.map(x => x.runs)); d.extended = true;
    } let quality = 'good', clusters = 0, usedN = 0;
    if (d.flags & 0x4001 || d.flags & 0x8000) { out.push({ name: nm.name, dir, size: d.size, quality: 'unsupported', path: null }); continue; } // compressed / encrypted / sparse-flagged
    if (d.runs) for (const r of d.runs) if (r.lcn !== null) for (let k = 0; k < r.len; k++) { clusters++; if (used(r.lcn + k)) usedN++; }
    if (d.runs) quality = usedN === 0 ? 'good' : usedN === clusters ? 'overwritten' : 'partial';
    const fragments = d.runs ? d.runs.filter(r => r.lcn !== null).length : 1;
    const f = { name: nm.name, dir, size: d.size, quality, fragments, mtime: p.mtime ? new Date(p.mtime / 1e4 - 11644473600000).toISOString() : null, path: null };
    if (quality !== 'overwritten') {
      const rel = path.join(...dir.split('/').filter(Boolean).map(safe), safe(nm.name));
      const target = path.join(outDir, rel); fs.mkdirSync(path.dirname(target), { recursive: true });
      const w = fs.openSync(target, 'w'); let left = d.size;
      if (d.resident) fs.writeSync(w, d.resident);
      else for (const r of d.runs) { let n = r.len * cs; while (n > 0 && left > 0) { const c = Math.min(n, left, 4 << 20); fs.writeSync(w, r.lcn === null ? Buffer.alloc(c) : rd(r.lcn * cs + (r.len * cs - n), c)); n -= c; left -= c; } }
      fs.closeSync(w); f.path = target;
    }
    out.push(f); if (opts.onProgress) opts.onProgress(out.length);
  }
  fs.closeSync(fd);
  return { ok: true, fsType: 'NTFS', files: out };
}
function safe(s) { return s.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_') || '_'; }
module.exports = { scanNtfs };
