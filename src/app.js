// REZZIG Recovery - renderer logic
const $ = (s) => document.querySelector(s);
const state = {
  drives: [], selected: null, mode: 'quick', image: null,
  files: [], selectedFiles: new Set(), cat: 'all', dest: null, scanStart: 0, sessionDir: null
};
const FAMILY_LABELS = { all: 'الكل', photos: 'صور', videos: 'فيديو', audio: 'صوت', docs: 'مستندات', archives: 'أرشيف', other: 'أخرى' };
const MODE_LABEL = { quick: 'النمط: فحص سريع بالأسماء (FAT وNTFS وexFAT)', freespace: 'النمط: فحص المساحة الحرة (RAW)', wholespace: 'النمط: فحص عميق (كل القرص)' };
const QUALITY = { overwritten: ['● ممسوح (لا يُستعاد)', '#c0392b'], good: ['● سليم', '#2e9e5b'], partial: ['● جزئي', '#c07d10'], unknown: ['● غير مؤكد', '#5b6b85'] };

function show(v) {
  for (const id of ['v1', 'v2', 'v3', 'v4']) document.getElementById(id).classList.toggle('on', id === v);
}
function fmtSize(b) {
  if (b >= 1e9) return (b / 1e9).toFixed(1) + ' GB';
  if (b >= 1e6) return (b / 1e6).toFixed(1) + ' MB';
  if (b >= 1e3) return (b / 1e3).toFixed(1) + ' KB';
  return b + ' B';
}
function fmtTime(s) { return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'); }

// ---------- view 1 ----------
async function loadDrives() {
  const r = await window.rz.listDrives();
  state.drives = r.drives || [];
  renderDrives();
}
function renderDrives() {
  const el = $('#driveList');
  el.innerHTML = '';
  if (!state.drives.length) {
    el.innerHTML = '<p style="color:#5b6b85">لم يُعثر على أقراص. شغّل البرنامج كمسؤول، أو افتح صورة قرص.</p>';
  }
  for (const d of state.drives) {
    const card = document.createElement('div');
    card.className = 'drive' + (state.selected === d ? ' sel' : '');
    const isSsd = /ssd/i.test(d.kind);
    card.innerHTML = `<div class="ic" style="font-size:20px;font-weight:800;color:#0d47a1">${d.kind === 'USB' ? 'USB' : (isSsd ? 'SSD' : 'HDD')}</div>
      <div class="nm">${d.name} ${d.letter ? '(' + d.letter + (String(d.letter).length === 1 ? ':)' : ')') : ''}</div>
      <div class="meta">${d.fs} · ${fmtSize(d.size)}</div>
      <div class="meta">المساحة الحرة: ${fmtSize(d.free)}</div>
      <div class="bar"><i class="ok" style="width:${d.size ? Math.round(100 * (d.size - d.free) / d.size) : 0}%"></i></div>`;
    card.onclick = () => { state.selected = d; state.image = null; $('#btnScan').disabled = false; renderDrives(); };
    el.appendChild(card);
  }
}
$('#btnImage').onclick = async () => {
  const img = await window.rz.pickImage();
  if (!img) return;
  state.image = img; state.selected = { id: img.path, name: 'صورة قرص', letter: '', fs: 'image', size: img.size, free: 0, kind: 'IMG' };
  $('#btnScan').disabled = false; renderDrives();
};
$('#btnDeep').onclick = () => {
  const order = ['quick', 'freespace', 'wholespace'];
  state.mode = order[(order.indexOf(state.mode) + 1) % 3];
  $('#btnDeep').textContent = MODE_LABEL[state.mode];
};
$('#btnScan').onclick = async () => {
  if (!state.selected) return;
  const families = [...document.querySelectorAll('#famPicks input:checked')].map(i => i.value);
  const r = await window.rz.startScan({
    device: state.selected.id, mode: state.mode, families, deviceSize: state.selected.size
  });
  if (!r.ok) { alert('تعذر بدء الفحص: ' + (r.error || '')); return; }
  state.sessionDir = r.sessionDir;
  state.scanStart = Date.now();
  $('#scanTitle').textContent = ({ quick: 'فحص سريع بالأسماء — ', freespace: 'فحص المساحة الحرة — ', wholespace: 'فحص عميق — ' }[state.mode]) + state.selected.name;
  $('#scanSub').textContent = 'لا تُغلق البرنامج ولا تستعمل القرص أثناء الفحص. الفحص يقرأ فقط ولا يكتب شيئاً على القرص.';
  show('v2');
};
$('#btnStop').onclick = () => window.rz.stopScan();

window.rz.onProgress(({ count, pct }) => {
  $('#stFound').textContent = count.toLocaleString('ar-DZ');
  $('#stElapsed').textContent = fmtTime((Date.now() - state.scanStart) / 1000);
  if (pct != null) { $('#scanPct').textContent = pct + '%'; $('#scanBar').style.width = pct + '%'; }
  else { $('#scanPct').textContent = '…'; }
  $('#scanDetail').textContent = 'الملفات تظهر هنا فور العثور عليها';
});

window.rz.onDone((res) => {
  if (!res.ok) { alert('انتهى الفحص بخطأ: ' + (res.error || 'غير معروف')); show('v1'); return; }
  state.files = res.files || [];
  if (!state.files.length) alert('لم يُعثر على ملفات محذوفة بأسمائها في هذا القرص.' + (res.note === 'not-fat' ? ' (نظام الملفات غير معروف أو القرص مهيّأ.)' : '') + '\nجرّب النمط «فحص المساحة الحرة» أو «فحص عميق» (استرجاع RAW بدون أسماء).');
  state.selectedFiles = new Set(state.files.filter(f => f.quality !== 'overwritten').map(f => f.id));
  state.cat = 'all';
  renderResults();
  show('v3');
});

// ---------- view 3 ----------
function renderResults() {
  const counts = {};
  for (const f of state.files) counts[f.family] = (counts[f.family] || 0) + 1;
  $('#resTitle').textContent = `وُجد ${state.files.length.toLocaleString('ar-DZ')} ملفاً — حدّد ما تريد استرجاعه`;
  const cats = $('#catList'); cats.innerHTML = '';
  for (const key of ['all', 'photos', 'videos', 'audio', 'docs', 'archives', 'other']) {
    const n = key === 'all' ? state.files.length : (counts[key] || 0);
    if (key !== 'all' && !n) continue;
    const div = document.createElement('div');
    div.className = 'cat' + (state.cat === key ? ' on' : '');
    div.innerHTML = `${FAMILY_LABELS[key]} <span>${n.toLocaleString('ar-DZ')}</span>`;
    div.onclick = () => { state.cat = key; renderResults(); };
    cats.appendChild(div);
  }
  const grid = $('#fileGrid'); grid.innerHTML = '';
  const q0 = ($('#searchBox') && $('#searchBox').value || '').toLowerCase();
  const list = state.files.filter(f => (state.cat === 'all' || f.family === state.cat) && (!q0 || (f.name + ' ' + (f.dir || '')).toLowerCase().includes(q0)));
  for (const f of list.slice(0, 400)) {
    const q = QUALITY[f.quality] || QUALITY.unknown;
    const card = document.createElement('div');
    card.className = 'file';
    card.innerHTML = `<div class="chk${state.selectedFiles.has(f.id) ? '' : ' off'}">✓</div>
      <div class="thumb" data-ext="${f.ext}" style="font-size:15px;font-weight:800;color:#5b6b85">${f.ext.toUpperCase()}</div>
      <div class="fn" dir="auto" title="${f.dir ? f.dir + '/' : ''}${f.name}">${f.dir && f.dir !== '/' ? '<small dir="ltr" style="color:#5b6b85;unicode-bidi:isolate">' + f.dir + '/</small> ' : ''}<span dir="auto" style="unicode-bidi:isolate">${f.name}</span></div>
      <div class="fs">${fmtSize(f.size)}</div>
      <div class="q ${f.quality === 'good' ? 'good' : 'mid'}" style="color:${q[1]}">${q[0]}</div>`;
    card.onclick = () => {
      if (state.selectedFiles.has(f.id)) state.selectedFiles.delete(f.id); else state.selectedFiles.add(f.id);
      renderSelInfo();
      card.querySelector('.chk').classList.toggle('off');
      showPreview(f);
    };
    if (['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'].includes(f.ext)) {
      window.rz.previewFile(f.path).then(r => {
        const img = document.createElement('img'); img.src = r.dataUrl;
        const t = card.querySelector('.thumb'); t.textContent = ''; t.appendChild(img);
      }).catch(() => { });
    }
    grid.appendChild(card);
  }
  renderSelInfo();
}
function renderSelInfo() {
  const sel = state.files.filter(f => state.selectedFiles.has(f.id));
  const total = sel.reduce((a, f) => a + f.size, 0);
  $('#selInfo').textContent = `المحدد: ${sel.length.toLocaleString('ar-DZ')} ملفات · ${fmtSize(total)}`;
}
function showPreview(f) {
  const q = QUALITY[f.quality] || QUALITY.unknown;
  $('#pvName').textContent = f.name;
  $('#pvSize').textContent = fmtSize(f.size);
  $('#pvType').textContent = f.ext.toUpperCase();
  const pq = $('#pvQuality'); pq.textContent = q[0]; pq.style.color = q[1]; pq.style.fontWeight = '700';
  if (['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'].includes(f.ext)) {
    window.rz.previewFile(f.path).then(r => {
      $('#pvBox').innerHTML = `<img src="${r.dataUrl}" style="max-width:100%;max-height:150px;border-radius:10px">`;
    }).catch(() => { $('#pvBox').textContent = '—'; });
  } else $('#pvBox').textContent = f.ext.toUpperCase();
}
$('#btnSelAll').onclick = () => {
  const visibles = state.files.filter(f => state.cat === 'all' || f.family === state.cat);
  const allOn = visibles.every(f => state.selectedFiles.has(f.id));
  for (const f of visibles) { if (allOn) state.selectedFiles.delete(f.id); else state.selectedFiles.add(f.id); }
  renderResults();
};
$('#btnRecover').onclick = () => {
  const sel = state.files.filter(f => state.selectedFiles.has(f.id));
  if (!sel.length) { alert('حدّد ملفاً واحداً على الأقل.'); return; }
  show('v4');
};

// ---------- view 4 ----------
$('#btnDest').onclick = async () => {
  const p = await window.rz.pickFolder();
  if (p) { state.dest = p; $('#destPath').textContent = p; $('#btnDoRecover').disabled = false; }
};
$('#btnDoRecover').onclick = async () => {
  const sel = state.files.filter(f => state.selectedFiles.has(f.id));
  const r = await window.rz.recoverFiles({ files: sel, dest: state.dest });
  const okCount = r.saved.filter(s => s.ok).length;
  const total = sel.reduce((a, f) => a + f.size, 0);
  $('#successTitle').textContent = `تم استرجاع ${okCount.toLocaleString('ar-DZ')} من ${sel.length.toLocaleString('ar-DZ')} ملفات`;
  $('#successDetail').textContent = `${fmtSize(total)} نُقلت إلى ${state.dest}`;
  $('#successBox').classList.remove('hidden');
  $('#btnDoRecover').disabled = true;
  $('#btnOpenDest').disabled = false;
};
$('#btnOpenDest').onclick = () => window.rz.openPath(state.dest);
$('#btnAgain').onclick = () => { state.files = []; state.selectedFiles = new Set(); state.dest = null; $('#destPath').textContent = 'لم يُختر مجلد بعد'; $('#successBox').classList.add('hidden'); $('#btnDoRecover').disabled = true; $('#btnOpenDest').disabled = true; $('#btnScan').disabled = !state.selected; show('v1'); };

// ---------- boot ----------
(async () => {
  const info = await window.rz.engineInfo();
  if (info.needsAdmin) $('#adminWarn').classList.remove('hidden');
  await loadDrives();
})();

// ---------- autotest (RZ_AUTOTEST=1 only) ----------
if (location.hash === '#autotest') {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  (async () => {
    await sleep(1500);
    await window.rzTest.shot('run-1-drives.png');
    document.querySelector('#driveList .drive')?.click();
    await sleep(300);
    document.getElementById('btnScan').click();
    await sleep(4000);
    await window.rzTest.shot('run-2-scanning.png');
  })();
  window.rz.onDone(async () => {
    await sleep(2500); // let thumbnails load
    await window.rzTest.shot('run-3-results.png');
    document.getElementById('btnRecover').click();
    await sleep(600);
    await window.rzTest.shot('run-4-recover.png');
    const sel = state.files.filter(f => state.selectedFiles.has(f.id));
    const dest = '/tmp/rz-recovered';
    const r = await window.rz.recoverFiles({ files: sel, dest });
    console.log('AUTOTEST-RECOVER', JSON.stringify(r));
    const sv = await window.rz.saveScan({ files: state.files, target: '/tmp/rz-test.rzscan' });
    const cv = await window.rz.saveScan({ files: state.files, target: '/tmp/rz-test.csv', csv: true });
    const ld = await window.rz.loadScan({ target: '/tmp/rz-test.rzscan' });
    console.log('AUTOTEST-SAVELOAD', sv.ok, cv.ok, state.files.length, ld.files.length, ld.missing);
    document.title = 'AUTOTEST-DONE ' + r.saved.filter(s => s.ok).length;
  });
}

if ($('#searchBox')) $('#searchBox').oninput = () => renderResults();

$('#btnSaveScan').onclick = async () => { const r = await window.rz.saveScan({ files: state.files }); if (r.ok) alert('تم الحفظ. تبقى الملفات المستخرجة في مجلد الجلسة المؤقت: لا تحذفه إن أردت فتح النتائج لاحقاً.'); };
$('#btnCsv').onclick = async () => { await window.rz.saveScan({ files: state.files, csv: true }); };
$('#btnLoadScan').onclick = async () => {
  const r = await window.rz.loadScan({});
  if (!r.ok) { if (!r.canceled) alert('ملف نتائج غير صالح'); return; }
  state.files = r.files; state.selectedFiles = new Set(r.files.filter(f => f.quality !== 'overwritten').map(f => f.id)); state.cat = 'all';
  renderResults(); show('v3');
  if (r.missing) alert('تعذّر العثور على ' + r.missing + ' ملف(ات) مستخرجة (حُذف مجلد الجلسة).');
};
