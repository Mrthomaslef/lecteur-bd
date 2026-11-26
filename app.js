/* Lecteur BD — lecture de BD (PDF / CBZ) depuis Google Drive, pensé pour le téléphone. */
import * as pdfjsLib from './vendor/pdf.min.mjs';
import { detectPanels } from './panels.js?v=3';
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;

const DEFAULTS = {
  folderId: '1Tb72YoAcV1r0sGqQa6wXOFHakyn4Qwgp', // Mon Drive / 06 - Loisirs / Bande dessinée
  clientId: '817822977351-5m288vfdn4arbv5o35rd8skt2le8ektu.apps.googleusercontent.com',
};
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const API = 'https://www.googleapis.com/drive/v3';
const MAX_CACHED = 12; // albums gardés hors-ligne (les plus récents)

const $ = (id) => document.getElementById(id);
const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
const ls = {
  get(k, d) { try { const v = localStorage.getItem('lbd_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('lbd_' + k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem('lbd_' + k); },
};
const cfg = () => ({ ...DEFAULTS, ...ls.get('cfg', {}) });
const vibrate = (ms = 10) => { try { navigator.vibrate && navigator.vibrate(ms); } catch {} };

/* ================= IndexedDB (albums hors-ligne + couvertures) ================= */
let dbP;
function db() {
  dbP ||= new Promise((res, rej) => {
    const r = indexedDB.open('lecteur-bd', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('files', { keyPath: 'id' }); r.result.createObjectStore('covers'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbP;
}
async function idb(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error);
  });
}
const files = {
  get: (id) => idb('files', 'readonly', (s) => s.get(id)),
  put: (rec) => idb('files', 'readwrite', (s) => s.put(rec)),
  del: (id) => idb('files', 'readwrite', (s) => s.delete(id)),
  all: () => idb('files', 'readonly', (s) => s.getAll()),
  clear: () => idb('files', 'readwrite', (s) => s.clear()),
};
const covers = {
  get: (id) => idb('covers', 'readonly', (s) => s.get(id)),
  put: (id, blob) => idb('covers', 'readwrite', (s) => s.put(blob, id)),
};
let cachedIds = new Set();
async function refreshCachedIds() {
  try { cachedIds = new Set((await files.all()).map((f) => f.id)); } catch { cachedIds = new Set(); }
}
async function enforceCacheLimit(keepId) {
  const all = (await files.all()).sort((a, b) => b.ts - a.ts);
  for (const f of all.slice(MAX_CACHED)) if (f.id !== keepId) await files.del(f.id);
  await refreshCachedIds();
}

/* ================= Authentification Google ================= */
let tokenClient = null;
let pendingAuth = null;
const token = () => { const t = ls.get('tok'); return t && t.exp > Date.now() + 60000 ? t.t : null; };

function gisReady() {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    (function wait() {
      if (window.google?.accounts?.oauth2) return res();
      if (Date.now() - t0 > 10000) return rej(new Error('Google ne répond pas (connexion internet ?)'));
      setTimeout(wait, 100);
    })();
  });
}
function initTokenClient() {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: cfg().clientId,
    scope: SCOPE,
    callback: (r) => {
      if (r.error) return pendingAuth?.rej(new Error(r.error_description || r.error));
      ls.set('tok', { t: r.access_token, exp: Date.now() + (r.expires_in || 3600) * 1000 });
      ls.set('authed', true);
      pendingAuth?.res(r.access_token);
    },
    error_callback: (e) => pendingAuth?.rej(new Error(e?.type === 'popup_closed' ? 'Fenêtre de connexion fermée' : (e?.message || 'Connexion impossible'))),
  });
}
/** Doit être appelé depuis un geste utilisateur (tap) pour que la fenêtre Google s'ouvre. */
function login() {
  if (!window.google?.accounts?.oauth2) return gisReady().then(login);
  if (!tokenClient) initTokenClient();
  return new Promise((res, rej) => {
    pendingAuth = { res, rej };
    tokenClient.requestAccessToken({ prompt: ls.get('authed') ? '' : 'consent' });
  });
}
class AuthError extends Error {}

async function drive(path, params = {}, opts = {}) {
  const t = token();
  if (!t) throw new AuthError('Session expirée');
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + t }, signal: opts.signal });
  if (r.status === 401) { ls.del('tok'); throw new AuthError('Session expirée'); }
  if (!r.ok) {
    let msg = 'Erreur Drive ' + r.status;
    try { const j = await r.json(); msg = j.error?.message || msg; } catch {}
    throw new Error(msg);
  }
  return opts.raw ? r : r.json();
}
async function listFolder(id) {
  const out = [];
  let pageToken = '';
  do {
    const j = await drive('/files', {
      q: `'${id}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, size, thumbnailLink, modifiedTime)',
      pageSize: 1000, supportsAllDrives: true, includeItemsFromAllDrives: true,
      ...(pageToken ? { pageToken } : {}),
    });
    out.push(...j.files);
    pageToken = j.nextPageToken;
  } while (pageToken);
  return out;
}

/* ================= Bibliothèque ================= */
const FOLDER = 'application/vnd.google-apps.folder';
const isComic = (f) => f.mimeType === 'application/pdf' || /\.(pdf|cbz)$/i.test(f.name);
const strip = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function parseAlbum(f, seriesName) {
  let base = f.name.replace(/\.(pdf|cbz|zip)$/i, '').replace(/_/g, ' ').trim();
  // retire le nom de la série en tête (tolérant aux accents / ponctuation / pluriel)
  const words = strip(seriesName).split(' ');
  let rest = base;
  const restWords = base.split(/(\s+|[-.,:])/);
  let consumed = 0, wi = 0, chars = 0;
  for (const tok of restWords) {
    chars += tok.length;
    const st = strip(tok);
    if (!st) continue;
    if (wi < words.length && (st === words[wi] || st === words[wi] + 's' || st + 's' === words[wi])) { wi++; consumed = chars; } else break;
  }
  if (wi >= Math.min(words.length, 2) || (words.length === 1 && wi === 1)) rest = base.slice(consumed);
  rest = rest.replace(/^[\s\-.,:–]+/, '');
  let num = null, title = rest;
  let m = rest.match(/^(?:tome|t|vol\.?|volume|n°|#)?\s*0*(\d{1,3})(?!\d)[\s\-.–_:]*(.*)$/i);
  if (!m) m = base.match(/(?:^|\s)(?:tome|t)\s*0*(\d{1,3})(?!\d)[\s\-.–_:]*(.*)$/i);
  if (!m) m = base.match(/(?:^|\s)0*(\d{1,3})\s*[-–:.]+\s*(.*)$/);
  if (m) { num = +m[1]; title = m[2].trim(); }
  if (!title) title = num != null ? `Tome ${num}` : base;
  return { id: f.id, name: f.name, size: +f.size || 0, thumb: f.thumbnailLink || '', num, title, kind: /\.cbz$/i.test(f.name) ? 'cbz' : 'pdf' };
}
function sortAlbums(a, b) {
  if (a.num != null && b.num != null && a.num !== b.num) return a.num - b.num;
  if (a.num != null && b.num == null) return -1;
  if (b.num != null && a.num == null) return 1;
  return collator.compare(a.name, b.name);
}

let library = ls.get('lib', null); // { series: [{id, name, albums: [...]}], ts }
const byId = new Map();
function indexLibrary() {
  byId.clear();
  for (const s of library?.series || []) for (const a of s.albums) byId.set(a.id, { album: a, series: s });
}
indexLibrary();

async function loadLibrary() {
  const root = await listFolder(cfg().folderId);
  const series = [];
  const loose = root.filter((f) => f.mimeType !== FOLDER && isComic(f));
  const coverFolder = root.find((f) => f.mimeType === FOLDER && /^_couvertures/i.test(f.name));
  const folders = root.filter((f) => f.mimeType === FOLDER && f !== coverFolder);
  const coverMap = {};
  if (coverFolder) for (const c of await listFolder(coverFolder.id)) coverMap[c.name.replace(/\.jpe?g$/i, '')] = c.id;
  const lists = await Promise.all(folders.map(async (fo) => {
    const items = await listFolder(fo.id);
    const subs = items.filter((f) => f.mimeType === FOLDER);
    const subItems = (await Promise.all(subs.map((s) => listFolder(s.id)))).flat();
    return { fo, items: [...items, ...subItems].filter((f) => f.mimeType !== FOLDER && isComic(f)) };
  }));
  for (const { fo, items } of lists) {
    if (!items.length) continue;
    series.push({ id: fo.id, name: fo.name, albums: items.map((f) => parseAlbum(f, fo.name)).sort(sortAlbums) });
  }
  if (loose.length) series.push({ id: 'root', name: 'Divers', albums: loose.map((f) => parseAlbum(f, '')).sort(sortAlbums) });
  series.sort((a, b) => collator.compare(a.name, b.name));
  for (const se of series) for (const a of se.albums) a.cover = coverMap[a.id] || '';
  library = { series, ts: Date.now() };
  ls.set('lib', library);
  indexLibrary();
}

/* ================= Progression ================= */
const progress = ls.get('prog', {});
function saveProgress(id, page, total) {
  progress[id] = { p: page, n: total, ts: Date.now() };
  ls.set('prog', progress);
}

/* ================= Rendu bibliothèque ================= */
const view = { series: null, q: '' };
const palette = [['#ff9a3c', '#ff4e50'], ['#43cea2', '#185a9d'], ['#a18cd1', '#5b3aa0'], ['#f7971e', '#c7501a'], ['#36d1dc', '#3a47d5'], ['#ee9ca7', '#b0466a'], ['#56ab2f', '#2b6a1a'], ['#e65c00', '#9e2a00']];
const grad = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; const [a, b] = palette[h % palette.length]; return `linear-gradient(150deg, ${a}, ${b})`; };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function coverEl(album, label, extra = '') {
  const d = document.createElement('div');
  d.className = 'cover';
  d.style.background = grad(label.series || album.title);
  d.innerHTML = `<div class="ph">${album.num != null && !label.noNum ? `<span class="num">${album.num}</span>` : ''}${esc(label.ph)}</div>${extra}`;
  // 1) couverture générée localement (album déjà ouvert)  2) miniature Drive
  covers.get(album.id).then(async (blob) => {
    if (blob) return setImg(d, URL.createObjectURL(blob));
    if (album.cover && token()) {
      const b = await fetchCover(album).catch(() => null);
      if (b) return setImg(d, URL.createObjectURL(b));
    }
    if (album.thumb) setImg(d, album.thumb.replace(/=s\d+$/, '=s500'));
  }).catch(() => {});
  return d;
}
// file d'attente : 6 téléchargements de couverture en parallèle, gardées ensuite hors-ligne
const coverQ = []; let coverActive = 0; const coverP = new Map();
function fetchCover(album) {
  if (coverP.has(album.id)) return coverP.get(album.id);
  const p = new Promise((res, rej) => coverQ.push({ album, res, rej }));
  coverP.set(album.id, p);
  pumpCovers();
  return p;
}
function pumpCovers() {
  while (coverActive < 6 && coverQ.length) {
    const { album, res, rej } = coverQ.shift();
    coverActive++;
    drive(`/files/${album.cover}`, { alt: 'media' }, { raw: true })
      .then((r) => r.blob())
      .then(async (b) => { await covers.put(album.id, b).catch(() => {}); res(b); })
      .catch(rej)
      .finally(() => { coverActive--; pumpCovers(); });
  }
}
function setImg(d, src) {
  const img = new Image();
  img.referrerPolicy = 'no-referrer';
  img.alt = '';
  img.onload = () => { d.prepend(img); d.querySelector('.ph')?.remove(); };
  img.src = src;
}
function albumTile(a, s, showSeries) {
  const b = document.createElement('button');
  b.className = 'tile';
  const pr = progress[a.id];
  const pct = pr ? Math.round(((pr.p + 1) / pr.n) * 100) : 0;
  let extra = '';
  if (cachedIds.has(a.id)) extra += '<span class="dl"><svg viewBox="0 0 24 24"><path d="M5 12l5 5L20 7"/></svg></span>';
  if (pr && pct >= 98) extra += '<span class="done">Lu</span>';
  else if (pr) extra += `<span class="prog"><i style="width:${pct}%"></i></span>`;
  b.append(coverEl(a, { ph: a.title, series: s.name }, extra));
  b.insertAdjacentHTML('beforeend', `<div class="t">${esc(a.title)}</div><div class="s">${esc(showSeries ? s.name + (a.num != null ? ' · T' + a.num : '') : (a.num != null ? 'Tome ' + a.num : ''))}${pr && pct < 98 ? ' · ' + pct + '%' : ''}</div>`);
  b.onclick = () => openAlbum(a.id);
  return b;
}
function seriesTile(s) {
  const b = document.createElement('button');
  b.className = 'tile';
  const first = s.albums[0];
  const read = s.albums.filter((a) => progress[a.id] && (progress[a.id].p + 1) / progress[a.id].n >= 0.98).length;
  b.append(coverEl(first, { ph: s.name, series: s.name, noNum: true }, `<span class="stack">${s.albums.length}</span>`));
  b.insertAdjacentHTML('beforeend', `<div class="t">${esc(s.name)}</div><div class="s">${s.albums.length} album${s.albums.length > 1 ? 's' : ''}${read ? ` · ${read} lu${read > 1 ? 's' : ''}` : ''}</div>`);
  b.onclick = () => { history.pushState({ v: 'series', id: s.id }, ''); showSeries(s.id); };
  return b;
}

function render() {
  const has = !!library?.series?.length;
  $('connect').classList.toggle('hidden', has);
  $('searchWrap').classList.toggle('hidden', !has);
  const grid = $('grid');
  grid.innerHTML = '';
  $('empty').classList.add('hidden');
  $('continueSec').classList.add('hidden');
  $('gridTitle').classList.add('hidden');
  if (!has) { $('title').textContent = 'Mes BD'; $('backBtn').classList.add('hidden'); return; }

  const s = view.series && library.series.find((x) => x.id === view.series);
  $('backBtn').classList.toggle('hidden', !s);
  $('title').textContent = s ? s.name : 'Mes BD';

  if (view.q) {
    const q = strip(view.q);
    const hits = [];
    for (const se of library.series) for (const a of se.albums) if (strip(se.name + ' ' + a.name + ' ' + a.title).includes(q)) hits.push([a, se]);
    hits.forEach(([a, se]) => grid.append(albumTile(a, se, true)));
    if (!hits.length) { $('empty').textContent = 'Aucun album trouvé.'; $('empty').classList.remove('hidden'); }
    return;
  }
  if (s) {
    s.albums.forEach((a) => grid.append(albumTile(a, s, false)));
    return;
  }
  // accueil : reprendre + séries
  const recent = Object.entries(progress)
    .filter(([id, p]) => byId.has(id) && (p.p + 1) / p.n < 0.98)
    .sort((a, b) => b[1].ts - a[1].ts).slice(0, 12);
  if (recent.length) {
    const row = $('continueRow');
    row.innerHTML = '';
    for (const [id] of recent) { const { album, series } = byId.get(id); row.append(albumTile(album, series, true)); }
    $('continueSec').classList.remove('hidden');
  }
  $('gridTitle').textContent = `Séries (${library.series.length})`;
  $('gridTitle').classList.remove('hidden');
  library.series.forEach((se) => grid.append(seriesTile(se)));
}
function showSeries(id) { view.series = id; view.q = ''; $('search').value = ''; render(); $('library').scrollTop = 0; }

/* ================= Bannière / erreurs ================= */
function banner(msg, action, fn) {
  const b = $('banner');
  b.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action)}</button>` : ''}`;
  b.classList.remove('hidden');
  if (action) b.querySelector('button').onclick = () => { b.classList.add('hidden'); fn(); };
  else setTimeout(() => b.classList.add('hidden'), 3500);
}
const hideBanner = () => $('banner').classList.add('hidden');

async function sync({ silent } = {}) {
  if (!token()) {
    if (library && ls.get('authed')) banner('Connecte-toi pour actualiser la bibliothèque', 'Connexion', () => connectAndSync());
    render();
    return;
  }
  try {
    await loadLibrary();
    hideBanner();
    render();
  } catch (e) {
    if (e instanceof AuthError) banner('Session Google expirée', 'Reconnecter', () => connectAndSync());
    else if (!silent || !library) showError(e);
    render();
  }
}
async function connectAndSync() {
  $('connectErr').classList.add('hidden');
  try {
    await login();
    $('connectBtn').textContent = 'Chargement de la bibliothèque…';
    await refreshCachedIds();
    await sync();
  } catch (e) { showError(e); }
  finally { $('connectBtn').textContent = 'Se connecter à Google Drive'; }
}
function showError(e) {
  console.error(e);
  let msg = e.message || String(e);
  if (/origin|idpiframe|invalid_client|redirect_uri/i.test(msg)) msg = "Ce client Google n'autorise pas cette adresse. Voir Réglages › Avancé.";
  if (/has not been used|is disabled|accessNotConfigured/i.test(msg)) msg = "L'API Google Drive n'est pas activée pour ce client Google.";
  if (!library) { $('connectErr').textContent = msg; $('connectErr').classList.remove('hidden'); }
  else banner(msg);
}

/* ================= Téléchargement ================= */
const downloads = new Map(); // id -> Promise<Blob>
function download(album, onProgress) {
  if (downloads.has(album.id)) return downloads.get(album.id);
  const p = (async () => {
    const r = await drive(`/files/${album.id}`, { alt: 'media', supportsAllDrives: true }, { raw: true });
    const total = +r.headers.get('content-length') || album.size || 0;
    let blob;
    if (r.body && total) {
      const reader = r.body.getReader();
      const chunks = []; let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); got += value.length;
        onProgress?.(got / total);
      }
      blob = new Blob(chunks, { type: album.kind === 'cbz' ? 'application/zip' : 'application/pdf' });
    } else blob = await r.blob();
    try {
      await files.put({ id: album.id, name: album.name, blob, size: blob.size, ts: Date.now() });
      await enforceCacheLimit(album.id);
    } catch (e) { console.warn('Stockage hors-ligne impossible', e); }
    return blob;
  })();
  downloads.set(album.id, p);
  p.finally(() => downloads.delete(album.id));
  return p;
}

/* ================= Documents (PDF / CBZ) ================= */
async function openDoc(blob, kind) {
  if (kind === 'cbz') {
    if (!window.JSZip) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'vendor/jszip.min.js'; s.onload = res; s.onerror = rej; document.head.append(s); });
    const zip = await JSZip.loadAsync(blob);
    const entries = Object.values(zip.files).filter((f) => !f.dir && /\.(jpe?g|png|webp|gif|avif)$/i.test(f.name) && !/__MACOSX/.test(f.name)).sort((a, b) => collator.compare(a.name, b.name));
    const urls = new Map(), sizes = new Map();
    const getImg = async (i) => {
      if (!urls.has(i)) urls.set(i, URL.createObjectURL(await entries[i].async('blob')));
      const img = new Image(); img.src = urls.get(i); await img.decode();
      sizes.set(i, { w: img.naturalWidth, h: img.naturalHeight });
      return img;
    };
    return {
      num: entries.length,
      async size(i) { if (!sizes.has(i)) await getImg(i); return sizes.get(i); },
      async render(i) { return { el: await getImg(i), scale: Infinity }; },
      destroy() { urls.forEach((u) => URL.revokeObjectURL(u)); },
    };
  }
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false }).promise;
  const pages = new Map();
  const page = (i) => { if (!pages.has(i)) pages.set(i, pdf.getPage(i + 1)); return pages.get(i); };
  return {
    num: pdf.numPages,
    async size(i) { const vp = (await page(i)).getViewport({ scale: 1 }); return { w: vp.width, h: vp.height }; },
    async render(i, pxScale) {
      const pg = await page(i);
      let vp = pg.getViewport({ scale: pxScale });
      const maxPx = 4096 * 4096 * 0.6; // limite mémoire canvas iOS
      if (vp.width * vp.height > maxPx) vp = pg.getViewport({ scale: pxScale * Math.sqrt(maxPx / (vp.width * vp.height)) });
      const c = document.createElement('canvas');
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      await pg.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp }).promise;
      return { el: c, scale: vp.scale };
    },
    destroy() { pdf.destroy(); },
  };
}

/* ================= Lecteur ================= */
const R = {
  doc: null, id: null, album: null, series: null, i: 0, fit: ls.get('fit', 'page'),
  cache: new Map(), // i -> {el, scale, w, h} (w,h = taille native de la page)
  panels: new Map(), pi: 0, free: false,
  slots: [], z: 1, x: 0, y: 0, base: 1, W: 0, H: 0, token: 0, uiTimer: 0,
};
const reader = $('reader'), track = $('track');
for (let k = 0; k < 3; k++) { const s = document.createElement('div'); s.className = 'slot'; s.style.transform = `translateX(${(k - 1) * 100}%)`; track.append(s); R.slots.push(s); }

function setLoader(on, txt, pct) {
  $('loader').classList.toggle('hidden', !on);
  if (txt) $('loaderTxt').textContent = txt;
  $('loaderBar').parentElement.classList.toggle('hidden', pct == null);
  if (pct != null) $('loaderBar').style.width = Math.round(pct * 100) + '%';
}
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), 1400); }

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && R.doc) keepAwake(true); });

async function openAlbum(id, { push = true, local } = {}) {
  const info = byId.get(id);
  R.album = local ? local.album : info?.album;
  R.series = local ? null : info?.series;
  R.id = id;
  const myToken = ++R.token;
  // la fenêtre Google doit s'ouvrir pendant le tap (sinon bloquée par iOS)
  const authP = !local && !cachedIds.has(id) && !token() && navigator.onLine ? login() : null;
  authP?.catch(() => {});
  if (push) history.pushState({ v: 'reader', id }, '');
  reader.classList.remove('hidden', 'ui-off');
  $('endCard').classList.add('hidden');
  $('rTitle').textContent = R.album.title;
  $('rSub').textContent = R.series ? R.series.name + (R.album.num != null ? ' · Tome ' + R.album.num : '') : R.album.name;
  clearReader();
  keepAwake(true);
  try {
    let blob = local?.blob;
    if (!blob) {
      setLoader(true, 'Ouverture…');
      const rec = await files.get(id).catch(() => null);
      if (rec) { blob = rec.blob; rec.ts = Date.now(); files.put(rec).catch(() => {}); }
      else {
        if (!navigator.onLine) throw new Error("Album non téléchargé et pas de connexion internet.");
        if (authP) await authP; else if (!token()) throw new AuthError('Session expirée');
        const mb = R.album.size ? ` (${(R.album.size / 1048576).toFixed(0)} Mo)` : '';
        setLoader(true, 'Téléchargement depuis le Drive' + mb, 0);
        blob = await download(R.album, (p) => { if (myToken === R.token) setLoader(true, null, p); });
      }
    }
    if (myToken !== R.token) return;
    setLoader(true, 'Préparation des pages…');
    const doc = await openDoc(blob, R.album.kind);
    if (myToken !== R.token) { doc.destroy(); return; }
    R.doc = doc;
    const saved = progress[id];
    R.i = saved && saved.p < doc.num - 1 ? saved.p : 0;
    R.panels.clear(); R.pi = 0; R.free = false;
    $('slider').max = doc.num;
    await showPage(R.i);
    setLoader(false);
    if (saved && R.i > 0) toast(`Reprise page ${R.i + 1}`);
    scheduleUiHide();
    refreshCachedIds();
    makeCover(id);
  } catch (e) {
    if (myToken !== R.token) return;
    setLoader(false);
    closeReader(true);
    if (e instanceof AuthError) banner('Session Google expirée', 'Reconnecter', () => login().then(() => openAlbum(id)).catch(showError));
    else showError(e);
  }
}
async function makeCover(id) {
  if (!R.doc || id === 'local' || (await covers.get(id).catch(() => null))) return;
  try {
    const sz = await R.doc.size(0);
    const { el } = await R.doc.render(0, 360 / sz.w);
    let c = el;
    if (el.tagName === 'IMG') { c = document.createElement('canvas'); c.width = 360; c.height = Math.round(360 * sz.h / sz.w); c.getContext('2d').drawImage(el, 0, 0, c.width, c.height); }
    c.toBlob((b) => b && covers.put(id, b), 'image/jpeg', 0.8);
  } catch {}
}
function clearReader() {
  R.cache.forEach((c) => { if (c.el.tagName === 'CANVAS') { c.el.width = c.el.height = 0; } });
  R.cache.clear();
  R.slots.forEach((s) => (s.innerHTML = ''));
  $('mask').classList.add('hidden');
  if (R.doc) { R.doc.destroy(); R.doc = null; }
}
function closeReader(noHistory) {
  R.token++;
  clearReader();
  reader.classList.add('hidden');
  keepAwake(false);
  render();
  if (!noHistory && history.state?.v === 'reader') history.back();
}

function measure() { R.W = window.innerWidth; R.H = window.innerHeight; }
// modes de lecture : 'case' (case par case, défaut), 'page' (page entière), 'width' (largeur)
const MODES = { case: 'Case par case', page: 'Page entière', width: 'Largeur' };
R.mode = ls.get('mode', 'case');
function baseScale(sz) { R.fit = R.mode === 'width' ? 'width' : 'page'; return R.fit === 'width' ? R.W / sz.w : Math.min(R.W / sz.w, R.H / sz.h); }

async function getPage(i, wantPx) {
  let c = R.cache.get(i);
  const sz = c ? c : await R.doc.size(i);
  const need = wantPx ?? baseScale(sz) * Math.min(window.devicePixelRatio || 1, 3);
  if (c && (c.scale >= need * 0.95 || c.rendering)) return c;
  if (c) c.rendering = true;
  const r = await R.doc.render(i, need);
  const old = R.cache.get(i);
  if (old && old.el !== r.el && old.el.tagName === 'CANVAS') queueMicrotask(() => { old.el.width = old.el.height = 0; });
  c = { el: r.el, scale: r.scale, w: sz.w, h: sz.h };
  R.cache.set(i, c);
  return c;
}
function placeInSlot(slot, c, isCurrent) {
  slot.innerHTML = '';
  if (!c) return;
  const pg = document.createElement('div');
  pg.className = 'pg';
  const b = baseScale(c);
  pg.style.width = c.w * b + 'px';
  pg.style.height = c.h * b + 'px';
  pg.append(c.el);
  slot.append(pg);
  const dw = c.w * b, dh = c.h * b;
  const x = dw <= R.W ? (R.W - dw) / 2 : 0;
  const y = dh <= R.H ? (R.H - dh) / 2 : 0;
  pg.style.transform = `translate(${x}px, ${y}px)`;
  if (isCurrent) { R.base = b; R.z = 1; R.x = x; R.y = y; R.pg = pg; R.cw = c.w; R.ch = c.h; }
}
async function fillSlot(k, i, isCurrent) {
  const slot = R.slots[k];
  if (i < 0 || i >= R.doc.num) { slot.innerHTML = ''; return; }
  if (!R.cache.has(i)) slot.innerHTML = '<div class="spin"></div>';
  const tk = R.token;
  const c = await getPage(i);
  if (tk !== R.token || R.i !== (isCurrent ? i : R.i)) return;
  // l'index cible peut avoir changé entre-temps
  const expected = k === 1 ? R.i : k === 0 ? R.i - 1 : R.i + 1;
  if (expected !== i) return;
  placeInSlot(slot, c, isCurrent);
}
async function showPage(i) {
  measure();
  R.i = Math.max(0, Math.min(R.doc.num - 1, i));
  track.style.transition = 'none';
  track.style.transform = 'translateX(0)';
  await fillSlot(1, R.i, true);
  applyCase(false);
  fillSlot(0, R.i - 1, false);
  fillSlot(2, R.i + 1, false);
  // libère les pages éloignées
  for (const [k, c] of R.cache) if (Math.abs(k - R.i) > 2) { if (c.el.tagName === 'CANVAS') c.el.width = c.el.height = 0; R.cache.delete(k); }
  updateHud();
  if (R.id !== 'local') saveProgress(R.id, R.i, R.doc.num);
  if (R.i >= R.doc.num - 5) maybePrefetch();
}
function updateHud() {
  $('slider').value = R.i + 1;
  $('pageNum').textContent = `${R.i + 1} / ${R.doc.num}`;
  const ps = R.mode === 'case' ? R.panels.get(R.i) : null;
  $('pageNum').textContent = `${R.i + 1} / ${R.doc.num}` + (ps?.length && R.pi >= 0 && !R.free ? ` · case ${Math.min(R.pi, ps.length - 1) + 1}/${ps.length}` : '');
  $('fitLabel').textContent = MODES[R.mode];
}
function nextAlbum() {
  if (!R.series) return null;
  const idx = R.series.albums.findIndex((a) => a.id === R.id);
  return R.series.albums[idx + 1] || null;
}
function maybePrefetch() {
  const n = nextAlbum();
  if (!n || !ls.get('prefetch', true) || cachedIds.has(n.id) || !token() || !navigator.onLine) return;
  download(n).then(refreshCachedIds).catch(() => {});
}
function showEnd() {
  const n = nextAlbum();
  $('nextAlbumBtn').classList.toggle('hidden', !n);
  if (n) $('nextAlbumBtn').textContent = `Album suivant : ${n.num != null ? 'T' + n.num + ' · ' : ''}${n.title}`;
  $('endCard').classList.remove('hidden');
  reader.classList.remove('ui-off');
}

/* ---- tourner les pages ---- */
let animating = false;
function turn(dir) {
  if (!R.doc || animating) return;
  const target = R.i + dir;
  if (target >= R.doc.num) { snapBack(); return showEnd(); }
  if (target < 0) { snapBack(); return toast('Première page'); }
  animating = true;
  track.style.transition = 'transform .28s cubic-bezier(.2,.8,.2,1)';
  track.style.transform = `translateX(${-dir * R.W}px)`;
  const done = () => {
    track.removeEventListener('transitionend', done);
    clearTimeout(fallback);
    // rotation des slots sans re-rendu
    if (dir > 0) R.slots.push(R.slots.shift()); else R.slots.unshift(R.slots.pop());
    R.slots.forEach((s, k) => (s.style.transform = `translateX(${(k - 1) * 100}%)`));
    track.style.transition = 'none';
    track.style.transform = 'translateX(0)';
    R.i = target;
    if (R.mode === 'case') { R.pi = dir > 0 ? 0 : -2; R.free = false; }
    const cur = R.cache.get(R.i);
    if (cur) placeInSlot(R.slots[1], cur, true);
    animating = false;
    showPage(R.i);
  };
  const fallback = setTimeout(done, 400);
  track.addEventListener('transitionend', done);
  vibrate(6);
}
function snapBack() {
  track.style.transition = 'transform .22s ease-out';
  track.style.transform = 'translateX(0)';
}

/* ---- zoom / déplacement ---- */
function clampXY() {
  const dw = R.cw * R.base * R.z, dh = R.ch * R.base * R.z;
  const ox = R.x, oy = R.y;
  R.x = dw <= R.W ? (R.W - dw) / 2 : Math.min(0, Math.max(R.W - dw, R.x));
  R.y = dh <= R.H ? (R.H - dh) / 2 : Math.min(0, Math.max(R.H - dh, R.y));
  return { ox: ox - R.x, oy: oy - R.y };
}
function applyXf(anim) {
  if (!R.pg) return;
  R.pg.style.transition = anim ? 'transform .25s ease-out' : 'none';
  R.pg.style.transform = `translate(${R.x}px, ${R.y}px) scale(${R.z})`;
}
let rerenderT = 0;
function sharpen() {
  clearTimeout(rerenderT);
  rerenderT = setTimeout(async () => {
    if (!R.doc || R.z <= 1.05) return;
    const i = R.i, want = R.base * R.z * Math.min(window.devicePixelRatio || 1, 3);
    const c = R.cache.get(i);
    if (!c || c.scale >= want * 0.9 || c.scale === Infinity) return;
    const r = await R.doc.render(i, want);
    if (R.i !== i || !R.pg) return;
    const oldEl = c.el;
    c.el = r.el; c.scale = r.scale;
    R.pg.replaceChild(r.el, R.pg.firstChild);
    if (oldEl.tagName === 'CANVAS') oldEl.width = oldEl.height = 0;
  }, 220);
}
function zoomAt(px, py, z, anim) {
  z = Math.max(1, Math.min(6, z));
  const cx = (px - R.x) / R.z, cy = (py - R.y) / R.z;
  R.z = z;
  R.x = px - cx * z; R.y = py - cy * z;
  clampXY();
  applyXf(anim);
  sharpen();
}
const pannable = () => R.cw * R.base * R.z > R.W + 1 || R.ch * R.base * R.z > R.H + 1;

/* ---- lecture case par case ---- */
const mask = $('mask');
function getPanels(i) {
  if (R.panels.has(i)) return R.panels.get(i);
  const c = R.cache.get(i);
  if (!c) return [];
  let ps = [];
  try { ps = detectPanels(c.el); } catch (e) { console.warn(e); }
  if (ps.length < 2) ps = []; // couverture, pleine page : on lit la page entière
  // une zone trop grande pour être lisible à l'écran est découpée en 2-3 vues successives
  const b = Math.min(R.W / c.w, R.H / c.h);
  const views = [];
  for (const p of ps) {
    const pw = p.w * c.w * b, ph = p.h * c.h * b;
    // zone haute et large = probablement plusieurs bandes collées → une vue par bande
    const rows = p.h > 0.36 && p.w > 0.55 ? Math.min(3, Math.round(p.h / 0.26)) : 1;
    const z1 = Math.min((R.W - 12) / pw, (R.H - 24) / (ph / rows));
    const cols = z1 < 1.45 ? Math.min(3, Math.ceil(1.7 / z1)) : 1;
    if (rows * cols < 2) { views.push(p); continue; }
    const ov = 0.03, ch = p.h / rows, cw = p.w / cols;
    for (let r = 0; r < rows; r++) for (let q = 0; q < cols; q++) {
      const y0 = Math.max(p.y, p.y + r * ch - ov * p.h), y1 = Math.min(p.y + p.h, p.y + (r + 1) * ch + ov * p.h);
      const x0 = Math.max(p.x, p.x + q * cw - ov * p.w), x1 = Math.min(p.x + p.w, p.x + (q + 1) * cw + ov * p.w);
      views.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
  }
  ps = views;
  R.panels.set(i, ps);
  return ps;
}
const caseOn = () => R.mode === 'case' && !R.free && getPanels(R.i).length > 0;
function hideMask() { mask.classList.add('hidden'); }
function goPanel(k, anim) {
  const ps = getPanels(R.i);
  if (!ps.length || !R.pg) return;
  R.pi = k = Math.max(0, Math.min(ps.length - 1, k));
  const p = ps[k];
  const bw = R.cw * R.base, bh = R.ch * R.base;
  const pad = 0.003;
  const px = (p.x - pad) * bw, py = (p.y - pad) * bh, pw = (p.w + 2 * pad) * bw, ph = (p.h + 2 * pad) * bh;
  const top = R.W > R.H ? 8 : 12;
  const z = Math.max(1, Math.min(5, Math.min((R.W - 12) / pw, (R.H - 2 * top) / ph)));
  R.z = z;
  R.x = R.W / 2 - (px + pw / 2) * z;
  R.y = R.H / 2 - (py + ph / 2) * z;
  const dur = anim ? '.38s' : '0s';
  R.pg.style.transition = anim ? `transform ${dur} cubic-bezier(.3,.7,.2,1)` : 'none';
  R.pg.style.transform = `translate(${R.x}px, ${R.y}px) scale(${R.z})`;
  mask.style.transition = anim ? `all ${dur} cubic-bezier(.3,.7,.2,1)` : 'none';
  Object.assign(mask.style, { left: R.x + px * z + 'px', top: R.y + py * z + 'px', width: pw * z + 'px', height: ph * z + 'px' });
  mask.classList.remove('hidden');
  sharpen();
  updateHud();
}
function pageOverview(anim) {
  hideMask();
  R.z = 1; clampXY(); applyXf(anim);
}
function applyCase(anim) {
  if (R.mode !== 'case' || R.free) { hideMask(); return; }
  const ps = getPanels(R.i);
  if (!ps.length) { pageOverview(anim); updateHud(); return; }
  goPanel(R.pi === -2 ? ps.length - 1 : R.pi, anim);
}
async function next(dir) {
  if (!R.doc || animating) return;
  if (R.mode !== 'case') return turn(dir);
  if (R.free) { R.free = false; }
  const ps = getPanels(R.i);
  const n = R.pi + dir;
  if (ps.length && n >= 0 && n < ps.length) { vibrate(4); return goPanel(n, true); }
  // changement de page : fondu rapide puis 1re (ou dernière) case de la page
  const target = R.i + dir;
  if (target >= R.doc.num) return showEnd();
  if (target < 0) { toast('Première page'); return applyCase(true); }
  animating = true;
  vibrate(6);
  stage.style.transition = 'opacity .12s'; stage.style.opacity = '0';
  await new Promise((r) => setTimeout(r, 120));
  R.pi = dir > 0 ? 0 : -2;
  try { await showPage(target); } finally {
    stage.style.opacity = '1';
    animating = false;
  }
}

/* ---- gestes ---- */
const pts = new Map();
let g = null; // état du geste
let lastTap = { t: 0, x: 0, y: 0 }, tapTimer = 0;
const stage = $('stage');

stage.addEventListener('pointerdown', (e) => {
  if (!R.doc || animating) return;
  stage.setPointerCapture(e.pointerId);
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size === 1) {
    g = { mode: null, sx: e.clientX, sy: e.clientY, x0: R.x, y0: R.y, t: performance.now(), lx: e.clientX, lt: performance.now(), vx: 0, over: 0, moved: false };
  } else if (pts.size === 2) {
    const [a, b] = [...pts.values()];
    if (R.mode === 'case' && !R.free) { R.free = true; hideMask(); mask.style.transform = ''; }
    g = { mode: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y), z0: R.z, x0: R.x, y0: R.y, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, moved: true };
    snapBack();
  }
});
stage.addEventListener('pointermove', (e) => {
  if (!g || !pts.has(e.pointerId)) return;
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (g.mode === 'pinch' && pts.size >= 2) {
    const [a, b] = [...pts.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const z = Math.max(0.8, Math.min(6, g.z0 * d / g.d0));
    const cx = (g.mx - g.x0) / g.z0, cy = (g.my - g.y0) / g.z0;
    R.z = z; R.x = mx - cx * z; R.y = my - cy * z;
    applyXf(false);
    return;
  }
  const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
  if (!g.mode) {
    if (Math.hypot(dx, dy) < 8) return;
    g.moved = true;
    if (caseOn()) g.mode = 'cswipe';
    else if (pannable() && (R.z > 1.01 || Math.abs(dy) > Math.abs(dx))) g.mode = 'pan';
    else g.mode = Math.abs(dx) > Math.abs(dy) ? 'swipe' : 'pan';
  }
  const now = performance.now();
  g.vx = (e.clientX - g.lx) / Math.max(1, now - g.lt); g.lx = e.clientX; g.lt = now;
  if (g.mode === 'cswipe') {
    R.pg.style.transition = 'none';
    R.pg.style.transform = `translate(${R.x + dx * 0.35}px, ${R.y}px) scale(${R.z})`;
    mask.style.transition = 'none';
    mask.style.transform = `translateX(${dx * 0.35}px)`;
  } else if (g.mode === 'swipe') {
    let d = dx;
    if ((R.i === 0 && d > 0)) d *= 0.35;
    track.style.transition = 'none';
    track.style.transform = `translateX(${d}px)`;
  } else if (g.mode === 'pan') {
    R.x = g.x0 + dx; R.y = g.y0 + dy;
    const { ox } = clampXY();
    g.over = ox; // dépassement horizontal (bord atteint)
    applyXf(false);
    if (R.z <= 1.01 && R.fit === 'width' && Math.abs(ox) > 0) { /* bord en mode largeur */ }
  }
});
function endPointer(e) {
  if (!pts.has(e.pointerId)) return;
  pts.delete(e.pointerId);
  if (!g) return;
  if (g.mode === 'pinch') {
    if (pts.size === 1) { // continue en déplacement avec le doigt restant
      const p = [...pts.values()][0];
      if (R.z < 1) { R.z = 1; }
      clampXY(); applyXf(true); sharpen();
      g = { mode: 'pan', sx: p.x, sy: p.y, x0: R.x, y0: R.y, moved: true, over: 0, vx: 0, lx: p.x, lt: performance.now() };
      return;
    }
    if (R.z < 1.02) { R.z = 1; }
    clampXY(); applyXf(true); sharpen();
    g = null; return;
  }
  if (pts.size) return;
  const st = g; g = null;
  if (st.mode === 'cswipe') {
    const dx = e.clientX - st.sx;
    mask.style.transform = '';
    if (dx < -45 || st.vx < -0.4) next(1);
    else if (dx > 45 || st.vx > 0.4) next(-1);
    else goPanel(R.pi, true);
    return;
  }
  if (st.mode === 'swipe') {
    const dx = e.clientX - st.sx;
    if (dx < -R.W * 0.18 || st.vx < -0.45) turn(1);
    else if (dx > R.W * 0.18 || st.vx > 0.45) turn(-1);
    else snapBack();
    return;
  }
  if (st.mode === 'pan') {
    if (st.over < -70) turn(1); else if (st.over > 70) turn(-1);
    return;
  }
  if (!st.moved && performance.now() - st.t < 350) onTap(e.clientX, e.clientY);
}
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);

function onTap(x, y) {
  const now = performance.now();
  const dbl = now - lastTap.t < 300 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40;
  lastTap = { t: now, x, y };
  clearTimeout(tapTimer);
  if (dbl) {
    lastTap.t = 0;
    if (R.mode === 'case' && getPanels(R.i).length) {
      // double-tap : vue de la page entière ↔ retour à la case
      if (R.free) { R.free = false; goPanel(R.pi, true); } else { R.free = true; pageOverview(true); updateHud(); }
      return;
    }
    if (R.z > 1.05) { R.z = 1; clampXY(); applyXf(true); }
    else zoomAt(x, y, 2.5, true);
    return;
  }
  const zone = x < R.W * 0.3 ? -1 : x > R.W * 0.7 ? 1 : 0;
  if (zone && (R.mode === 'case' || R.z <= 1.05) && $('endCard').classList.contains('hidden')) { next(zone); hideUi(); return; }
  tapTimer = setTimeout(() => {
    if (!$('endCard').classList.contains('hidden')) return;
    reader.classList.toggle('ui-off');
    if (!reader.classList.contains('ui-off')) scheduleUiHide();
  }, 280);
}
function hideUi() { reader.classList.add('ui-off'); }
function scheduleUiHide() { clearTimeout(R.uiTimer); R.uiTimer = setTimeout(hideUi, 2500); }

stage.addEventListener('wheel', (e) => {
  if (!R.doc) return;
  e.preventDefault();
  if (e.ctrlKey) return zoomAt(e.clientX, e.clientY, R.z * Math.exp(-e.deltaY / 100), false);
  if (pannable() && !caseOn()) { R.x -= e.deltaX; R.y -= e.deltaY; clampXY(); applyXf(false); return; }
  if (Math.abs(e.deltaY) > 30 || Math.abs(e.deltaX) > 30) { clearTimeout(stage._w); stage._w = setTimeout(() => next(e.deltaY + e.deltaX > 0 ? 1 : -1), 40); }
}, { passive: false });
document.addEventListener('keydown', (e) => {
  if (reader.classList.contains('hidden')) return;
  if (e.key === 'ArrowRight' || e.key === ' ') next(1);
  else if (e.key === 'ArrowLeft') next(-1);
  else if (e.key === 'Escape') closeReader();
});
document.addEventListener('gesturestart', (e) => e.preventDefault()); // bloque le zoom natif iOS
window.addEventListener('resize', () => {
  if (!R.doc || reader.classList.contains('hidden')) return;
  clearTimeout(window._rz);
  window._rz = setTimeout(() => { R.panels.clear(); showPage(R.i); }, 150);
});

$('slider').addEventListener('input', (e) => { $('pageNum').textContent = `${e.target.value} / ${R.doc?.num || 1}`; clearTimeout(R.uiTimer); });
$('slider').addEventListener('change', (e) => { R.pi = 0; R.free = false; showPage(+e.target.value - 1); scheduleUiHide(); });
$('closeReader').onclick = () => closeReader();
$('endClose').onclick = () => closeReader();
$('nextAlbumBtn').onclick = () => { const n = nextAlbum(); if (n) openAlbum(n.id, { push: false }); };
$('fitBtn').onclick = () => {
  const order = ['case', 'page', 'width'];
  R.mode = order[(order.indexOf(R.mode) + 1) % 3];
  ls.set('mode', R.mode);
  R.free = false; R.pi = 0;
  toast(MODES[R.mode]);
  R.cache.clear();
  showPage(R.i);
  scheduleUiHide();
};

/* ================= Navigation / historique ================= */
window.addEventListener('popstate', (e) => {
  const st = e.state || {};
  if (!reader.classList.contains('hidden') && st.v !== 'reader') { closeReader(true); }
  if (st.v === 'series') { if (view.series !== st.id) showSeries(st.id); }
  else if (st.v !== 'reader') { view.series = null; render(); }
});
$('backBtn').onclick = () => history.back();
$('search').addEventListener('input', (e) => { view.q = e.target.value.trim(); render(); });

/* ================= Réglages ================= */
async function openSheet() {
  const c = cfg();
  $('folderId').value = c.folderId;
  $('clientId').value = c.clientId;
  $('prefetch').checked = ls.get('prefetch', true);
  $('acct').textContent = token() ? 'Google Drive connecté' : ls.get('authed') ? 'Session expirée' : 'Non connecté';
  $('logoutBtn').classList.toggle('hidden', !ls.get('authed'));
  $('sheet').classList.remove('hidden');
  const all = await files.all().catch(() => []);
  const mb = all.reduce((s, f) => s + (f.size || 0), 0) / 1048576;
  $('storage').textContent = `${all.length} album${all.length > 1 ? 's' : ''} · ${mb < 1024 ? mb.toFixed(0) + ' Mo' : (mb / 1024).toFixed(1) + ' Go'}`;
}
$('menuBtn').onclick = openSheet;
$('closeSheet').onclick = () => $('sheet').classList.add('hidden');
$('sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') $('sheet').classList.add('hidden'); });
$('prefetch').onchange = (e) => ls.set('prefetch', e.target.checked);
$('clearCache').onclick = async () => { await files.clear(); await refreshCachedIds(); openSheet(); render(); };
$('logoutBtn').onclick = () => {
  const t = token();
  if (t && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(t, () => {});
  ls.del('tok'); ls.del('authed'); ls.del('lib'); library = null; indexLibrary();
  $('sheet').classList.add('hidden'); render();
};
$('saveAdv').onclick = () => {
  const c = { folderId: $('folderId').value.trim() || DEFAULTS.folderId, clientId: $('clientId').value.trim() || DEFAULTS.clientId };
  const m = c.folderId.match(/folders\/([\w-]+)/); if (m) c.folderId = m[1];
  ls.set('cfg', c); tokenClient = null; ls.del('lib'); library = null; indexLibrary();
  $('sheet').classList.add('hidden'); render(); sync();
};
const pickFile = () => $('fileInput').click();
$('openFileBtn').onclick = () => { $('sheet').classList.add('hidden'); pickFile(); };
$('openFileBtn2').onclick = pickFile;
$('fileInput').onchange = (e) => {
  const f = e.target.files[0]; if (!f) return;
  e.target.value = '';
  const album = { id: 'local', name: f.name, title: f.name.replace(/\.(pdf|cbz)$/i, ''), num: null, kind: /\.cbz$/i.test(f.name) ? 'cbz' : 'pdf' };
  openAlbum('local', { local: { album, blob: f } });
};
$('connectBtn').onclick = connectAndSync;

/* ================= Tirer pour actualiser ================= */
(() => {
  const lib = $('library'), ptr = $('ptr');
  let y0 = null, dy = 0, busy = false;
  const start = (y) => { if (lib.scrollTop <= 0 && !busy && library) { y0 = y; dy = 0; } };
  const move = (y) => {
    if (y0 == null) return;
    dy = Math.max(0, y - y0);
    if (dy <= 0) return;
    const d = Math.min(dy * 0.5, 90);
    ptr.style.transition = 'none';
    ptr.style.opacity = Math.min(1, d / 60);
    ptr.style.transform = `translateY(${d - 20}px) rotate(${d * 4}deg)`;
  };
  const end = async () => {
    if (y0 == null) return;
    y0 = null;
    ptr.style.transition = 'transform .2s, opacity .2s';
    if (dy * 0.5 > 60) {
      busy = true; vibrate(15);
      ptr.classList.add('spin'); ptr.style.transform = 'translateY(40px)';
      if (token()) await sync(); else banner('Connecte-toi pour actualiser', 'Connexion', () => connectAndSync());
      ptr.classList.remove('spin'); busy = false;
    }
    ptr.style.opacity = 0; ptr.style.transform = 'translateY(-80px)';
  };
  lib.addEventListener('touchstart', (e) => start(e.touches[0].clientY), { passive: true });
  lib.addEventListener('touchmove', (e) => move(e.touches[0].clientY), { passive: true });
  lib.addEventListener('touchend', end);
  lib.addEventListener('mousedown', (e) => start(e.clientY));
  window.addEventListener('mousemove', (e) => { if (y0 != null && e.buttons) move(e.clientY); });
  window.addEventListener('mouseup', end);
})();

/* ================= Démarrage ================= */
history.replaceState({ v: 'home' }, '');
await refreshCachedIds();
render();
if (token()) sync({ silent: true });
else if (library && ls.get('authed')) banner('Connecte-toi pour actualiser la bibliothèque', 'Connexion', () => connectAndSync());
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
window.__lbd = { R, parseAlbum, get library() { return library; } }; // debug
