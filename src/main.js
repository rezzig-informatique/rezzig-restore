// REZZIG Recovery - Electron main process
// Original code. Engines: PhotoRec/TestDisk 7.2 (GPL, CGSecurity) driven via their documented CLI.
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const IS_WIN = process.platform === 'win32';
const ENGINES = path.join(__dirname, '..', 'engines');
const PHOTOREC = IS_WIN
  ? path.join(ENGINES, 'win', 'photorec_win.exe')
  : path.join(ENGINES, 'linux', 'photorec_static');

let win = null;
let scan = null; // { proc, sessionDir, device, mode, deviceSize }

// ---------- drives ----------
// Windows: PowerShell CIM. Linux (dev): lsblk. Always offers "disk image file" option.
function listDrivesWindows() {
  const ps = `
$vols = Get-Volume | Where-Object { $_.DriveLetter } | ForEach-Object {
  $part = $_ | Get-Partition -ErrorAction SilentlyContinue
  [pscustomobject]@{
    letter=$_.DriveLetter; label=$_.FileSystemLabel; fs=$_.FileSystem;
    size=$_.Size; free=$_.SizeRemaining; type=[string]$_.DriveType;
    disk=($part | Select-Object -First 1 -ExpandProperty DiskNumber -ErrorAction SilentlyContinue)
  }
}
$vols | ConvertTo-Json -Compress
`;
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-Command', ps], { timeout: 20000 }, (err, stdout) => {
      if (err) return resolve({ ok: false, error: String(err), drives: [] });
      try {
        let v = JSON.parse(stdout.trim() || '[]');
        if (!Array.isArray(v)) v = [v];
        resolve({
          ok: true,
          drives: v.map(d => ({
            id: `\\\\.\\${d.letter}:`,
            letter: d.letter,
            name: d.label || `القرص ${d.letter}:`,
            fs: d.fs || '?',
            size: d.size || 0,
            free: d.free || 0,
            kind: (d.fs === 'NTFS' || d.fs === 'FAT32' || d.fs === 'exFAT') && String(d.type).includes('Fixed') ? 'SSD/HDD' : 'USB',
            rawType: String(d.type)
          }))
        });
      } catch (e) { resolve({ ok: false, error: String(e), drives: [] }); }
    });
  });
}

function listDrivesLinux() {
  return new Promise((resolve) => {
    if (process.env.RZ_TEST_IMAGE) {
      const p = process.env.RZ_TEST_IMAGE;
      return resolve({ ok: true, drives: [{ id: p, letter: '', name: 'صورة قرص تجريبية', fs: (() => { try { const b = Buffer.alloc(512); const f = fs.openSync(p, 'r'); fs.readSync(f, b, 0, 512, 0); fs.closeSync(f); const o = b.toString('latin1', 3, 11); return o === 'NTFS    ' ? 'NTFS' : o === 'EXFAT   ' ? 'exFAT' : 'FAT'; } catch { return '?'; } })(), size: fs.statSync(p).size, free: 0, kind: 'USB', rawType: 'test' }] });
    }
    execFile('lsblk', ['-J', '-o', 'NAME,LABEL,FSTYPE,SIZE,FSAVAIL,MOUNTPOINT,TYPE,TRAN'], { timeout: 15000 }, (err, stdout) => {
      if (err) return resolve({ ok: false, error: String(err), drives: [] });
      try {
        const tree = JSON.parse(stdout).blockdevices || [];
        const drives = [];
        for (const d of tree) {
          for (const p of (d.children || [])) {
            if (p.mountpoint || p.fstype) {
              drives.push({
                id: `/dev/${p.name}`, letter: p.mountpoint || '', name: p.label || p.name,
                fs: p.fstype || '?', size: Number(p.size) || 0, free: Number(p.fsavail) || 0,
                kind: d.tran === 'usb' ? 'USB' : 'SSD/HDD', rawType: d.type
              });
            }
          }
        }
        resolve({ ok: true, drives });
      } catch (e) { resolve({ ok: false, error: String(e), drives: [] }); }
    });
  });
}

// ---------- scan control ----------
function sessionRoot() {
  const dir = path.join(app.getPath('userData'), 'scans', `scan-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function findResultsDir(sessionDir) {
  // photorec /d X writes into X.1 (then X.2 ...). We pass X=<sessionDir>/recup
  for (let i = 1; i <= 20; i++) {
    const p = `${path.join(sessionDir, 'recup')}.${i}`;
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const FAMILY_BY_EXT = {
  jpg: 'photos', jpeg: 'photos', png: 'photos', gif: 'photos', bmp: 'photos', tif: 'photos', tiff: 'photos', webp: 'photos', heic: 'photos', raw: 'photos', cr2: 'photos', nef: 'photos', dng: 'photos',
  mp4: 'videos', mov: 'videos', mkv: 'videos', avi: 'videos', wmv: 'videos', flv: 'videos', '3gp': 'videos', mts: 'videos', webm: 'videos',
  mp3: 'audio', wav: 'audio', ogg: 'audio', flac: 'audio', m4a: 'audio', aac: 'audio', wma: 'audio',
  pdf: 'docs', doc: 'docs', docx: 'docs', xls: 'docs', xlsx: 'docs', ppt: 'docs', pptx: 'docs', odt: 'docs', ods: 'docs', rtf: 'docs', csv: 'docs',
  zip: 'archives', rar: 'archives', '7z': 'archives', gz: 'archives', tar: 'archives',
  sqlite: 'other', db: 'other', vcf: 'other'
};
const FAMILY_LABELS = { photos: 'صور', videos: 'فيديو', audio: 'صوت', docs: 'مستندات', archives: 'أرشيف', other: 'أخرى' };

function integrityCheck(file, ext) {
  // Honest per-file validation: a complete file must end with its format's trailer.
  try {
    const fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    const tail = Buffer.alloc(Math.min(st.size, 4096));
    fs.readSync(fd, tail, 0, tail.length, Math.max(0, st.size - tail.length));
    const head = Buffer.alloc(Math.min(st.size, 16));
    fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    if (ext === 'jpg' || ext === 'jpeg') return tail.includes(Buffer.from([0xff, 0xd9])) ? 'good' : 'partial';
    if (ext === 'png') return tail.includes(Buffer.from('IEND')) ? 'good' : 'partial';
    if (ext === 'zip') return tail.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])) ? 'good' : 'partial';
    if (ext === 'pdf') return tail.includes(Buffer.from('%%EOF')) ? 'good' : 'partial';
    if (ext === 'gif') return tail[tail.length - 1] === 0x3b ? 'good' : 'partial';
    return 'unknown';
  } catch { return 'unknown'; }
}

function parseReportXml(resultsDir) {
  const xmlPath = path.join(resultsDir, 'report.xml');
  if (!fs.existsSync(xmlPath)) return [];
  const xml = fs.readFileSync(xmlPath, 'utf8');
  const files = [];
  const re = /<fileobject>([\s\S]*?)<\/fileobject>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const block = m[1];
    const name = (block.match(/<filename>([^<]+)<\/filename>/) || [])[1];
    const size = Number((block.match(/<filesize>(\d+)<\/filesize>/) || [])[1] || 0);
    if (!name || !size) continue;
    const base = path.basename(name);
    const ext = (base.split('.').pop() || '').toLowerCase();
    files.push({
      id: base,
      path: path.join(resultsDir, base),
      name: base,
      ext,
      size,
      family: FAMILY_BY_EXT[ext] || 'other',
      quality: integrityCheck(path.join(resultsDir, base), ext)
    });
  }
  return files;
}

function readSessionOffset(sessionDir) {
  // photorec.ses: "#<unixtime>\n<device>\n<offset> <something>\n..." updated periodically during scan
  const ses = path.join(sessionDir, 'photorec.ses');
  try {
    const lines = fs.readFileSync(ses, 'utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const n = parseInt(lines[i].split(' ')[0], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch { }
  return null;
}

let lastDevice = null;
function startScan(event, opts) {
  lastDevice = opts.device;
  // opts: { device, mode: 'freespace'|'wholespace', families: string[], deviceSize }
  if (scan) return { ok: false, error: 'scan-already-running' };
  const sessionDir = sessionRoot();
  if (opts.mode === 'quick') return startQuickScan(event, opts, sessionDir);
  const outBase = path.join(sessionDir, 'recup');
  // Recover every known family (PhotoRec default, ~480 formats); filtering happens in our UI.
  const args = ['/log', '/d', outBase, '/cmd', opts.device, [opts.mode, 'search'].join(',')];
  const env = { ...process.env, TERM: 'xterm', TERMINFO: '/lib/terminfo' };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(PHOTOREC, args, { cwd: sessionDir, windowsHide: true, env });
  scan = { proc, sessionDir, device: opts.device, mode: opts.mode, deviceSize: opts.deviceSize || 0 };
  let done = false;
  const timer = setInterval(() => {
    if (!scan || done) return;
    const rd = findResultsDir(sessionDir);
    let count = 0;
    if (rd) { try { count = fs.readdirSync(rd).filter(f => !f.endsWith('.xml')).length; } catch { } }
    const off = readSessionOffset(sessionDir);
    const pct = (off && scan.deviceSize) ? Math.min(99, Math.round((off * 512) / scan.deviceSize * 100)) : null;
    event.sender.send('scan-progress', { count, pct, offset: off });
  }, 2000);
  proc.on('error', (e) => {
    clearInterval(timer); done = true; scan = null;
    event.sender.send('scan-done', { ok: false, error: String(e) });
  });
  proc.on('exit', () => {
    clearInterval(timer); done = true;
    const rd = findResultsDir(sessionDir);
    const files = rd ? parseReportXml(rd) : [];
    const ses = scan.sessionDir; scan = null;
    event.sender.send('scan-done', { ok: true, sessionDir: ses, resultsDir: rd, files });
  });
  return { ok: true, sessionDir };
}

function startQuickScan(event, opts, sessionDir) {
  // Our own FAT scanner: restores original names + folders. Runs as a separate Node process, read-only on the source.
  const outDir = path.join(sessionDir, 'named');
  const resFile = path.join(sessionDir, 'named.json');
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const proc = spawn(process.execPath, [path.join(__dirname, 'scanany.js'), opts.device, outDir, resFile], { env, windowsHide: true });
  scan = { proc, sessionDir, device: opts.device, mode: 'quick', deviceSize: opts.deviceSize || 0 };
  let errTxt = '';
  proc.stderr.on('data', d => { errTxt += d; });
  const timer = setInterval(() => {
    let count = 0; const walk = (d) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : count++; } catch { } };
    walk(outDir); event.sender.send('scan-progress', { count, pct: null });
  }, 1000);
  proc.on('exit', () => {
    clearInterval(timer); scan = null;
    let r; try { r = JSON.parse(fs.readFileSync(resFile, 'utf8')); } catch { r = { ok: false, error: errTxt.slice(0, 300) || 'scan-failed' }; }
    if (!r.ok) { event.sender.send('scan-done', { ok: true, sessionDir, files: [], note: r.error === 'not-fat' ? 'not-fat' : r.error }); return; }
    const files = r.files.map((f, i) => {
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      return { id: 'n' + i, path: f.path, name: f.name, dir: f.dir, ext, size: f.size, mtime: f.mtime,
        family: FAMILY_BY_EXT[ext] || 'other', named: true,
        quality: f.quality === 'good' ? (f.path ? (integrityCheck(f.path, ext) === 'partial' ? 'partial' : 'good') : 'overwritten') : f.quality };
    });
    event.sender.send('scan-done', { ok: true, sessionDir, files, fsType: r.fsType });
  });
  return { ok: true, sessionDir };
}

function stopScan() {
  if (scan) { try { scan.proc.kill(); } catch { } }
  return { ok: true };
}

// ---------- ipc ----------
function setupIpc() {
  ipcMain.handle('list-drives', () => IS_WIN ? listDrivesWindows() : listDrivesLinux());
  ipcMain.handle('start-scan', (e, opts) => startScan(e, opts));
  ipcMain.handle('stop-scan', () => stopScan());
  ipcMain.handle('pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('pick-image', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'اختر ملف صورة قرص',
      filters: [{ name: 'Disk images', extensions: ['img', 'dd', 'e01', 'iso'] }],
      properties: ['openFile']
    });
    if (r.canceled) return null;
    const p = r.filePaths[0];
    return { path: p, size: fs.statSync(p).size };
  });
  ipcMain.handle('preview-file', (e, filePath) => {
    const data = fs.readFileSync(filePath);
    return { dataUrl: `data:image/${path.extname(filePath).slice(1)};base64,${data.toString('base64')}` };
  });
  ipcMain.handle('recover-files', (e, { files, dest }) => {
    const out = [];
    if (IS_WIN && scan == null && lastDevice && /^[A-Za-z]:/.test(dest) && /([A-Za-z]):/.test(lastDevice) &&
        dest[0].toUpperCase() === lastDevice.match(/([A-Za-z]):/)[1].toUpperCase())
      return { ok: false, error: 'same-drive' }; // never write recovered files onto the drive being recovered
    fs.mkdirSync(dest, { recursive: true });
    for (const f of files) {
      if (!f.path) { out.push({ name: f.name, ok: false, error: 'overwritten' }); continue; }
      const sub = f.dir ? path.join(dest, ...f.dir.split('/').filter(Boolean)) : dest;
      fs.mkdirSync(sub, { recursive: true });
      let target = path.join(sub, f.name);
      let n = 1;
      while (fs.existsSync(target)) {
        const ext = path.extname(f.name);
        target = path.join(sub, `${path.basename(f.name, ext)}_${n++}${ext}`);
      }
      try { fs.copyFileSync(f.path, target); out.push({ name: path.basename(target), ok: true }); }
      catch (err) { out.push({ name: f.name, ok: false, error: String(err) }); }
    }
    return { ok: true, saved: out };
  });
  ipcMain.handle('save-scan', async (e, { files, target, csv }) => {
    let t = target;
    if (!t) {
      const r = await dialog.showSaveDialog(win, { defaultPath: csv ? 'rezzig-results.csv' : 'scan.rzscan', filters: [csv ? { name: 'CSV', extensions: ['csv'] } : { name: 'REZZIG scan', extensions: ['rzscan'] }] });
      if (r.canceled) return { ok: false, canceled: true };
      t = r.filePath;
    }
    if (csv) {
      const q = (s) => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';
      const rows = ['name,folder,size_bytes,status,modified'].concat(files.map(f => [f.name, f.dir || '', f.size, f.quality, f.mtime || ''].map(q).join(',')));
      fs.writeFileSync(t, '\ufeff' + rows.join('\r\n'));
    } else {
      fs.writeFileSync(t, JSON.stringify({ app: 'rezzig-restore', version: 1, savedAt: new Date().toISOString(), files }));
    }
    return { ok: true, path: t };
  });
  ipcMain.handle('load-scan', async (e, { target } = {}) => {
    let t = target;
    if (!t) {
      const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'REZZIG scan', extensions: ['rzscan'] }] });
      if (r.canceled) return { ok: false, canceled: true };
      t = r.filePaths[0];
    }
    let d; try { d = JSON.parse(fs.readFileSync(t, 'utf8')); } catch { return { ok: false, error: 'bad-file' }; }
    if (!d || d.app !== 'rezzig-restore' || !Array.isArray(d.files)) return { ok: false, error: 'bad-file' };
    // keep only entries whose extracted data still exists
    const files = d.files.filter(f => f && typeof f.name === 'string' && (f.quality === 'overwritten' || (f.path && fs.existsSync(f.path))));
    return { ok: true, files, missing: d.files.length - files.length };
  });
  ipcMain.handle('open-path', (e, p) => shell.openPath(p));
  ipcMain.handle('engine-info', () => ({
    photorec: fs.existsSync(PHOTOREC),
    platform: process.platform,
    needsAdmin: IS_WIN
  }));
  ipcMain.handle('test-shot', async (e, name) => {
    const img = await win.webContents.capturePage();
    const p = path.join(process.env.RZ_SHOT_DIR || os.tmpdir(), name);
    fs.writeFileSync(p, img.toPNG());
    return p;
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1366, height: 860,
    minWidth: 1100, minHeight: 700,
    backgroundColor: '#f4f6fb',
    title: 'مسترجع رزيق - REZZIG Recovery',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'index.html'), process.env.RZ_AUTOTEST ? { hash: 'autotest' } : undefined);
}

app.whenReady().then(() => { setupIpc(); createWindow(); });
app.on('window-all-closed', () => { stopScan(); app.quit(); });
