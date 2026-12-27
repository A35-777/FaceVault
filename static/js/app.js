// FaceVault shell, routing, auth gate, index polling, welcome flow and photo lightbox.
import { api, qs, setUnauthorizedHandler } from './api.js';
import {
  $, $$, esc, icon, refreshIcons, fmtBytes, fmtDate, fmtDateTime, timeAgo, providerInfo, classInfo, scoreRing, scorePct,
  toast, openModal, closeModal, isModalOpen, confirmDialog, promptDialog, emptyState, setButtonLoading, personAvatar, personInitial,
} from './ui.js';
import { mountScanPage } from './scan.js';
import { loadOverview } from './pages/overview.js';
import { loadMyPhotos, loadLibrary } from './pages/photos.js';
import { loadReview } from './pages/review.js';
import { loadCleanup } from './pages/cleanup.js';
import { loadTrash } from './pages/trash.js';
import { loadPeople } from './pages/people.js';
import { loadStorage } from './pages/storage.js';
import { loadSettings } from './pages/settings.js';

const PAGE_META = {
  overview: ['Overview', 'Your private photo universe at a glance.'],
  scan: ['Face Scan', 'Scan yourself and the people you love. Find everyone in every photo.'],
  'my-photos': ['My Photos', 'Every indexed photo with the person you choose.'],
  review: ['Review Studio', 'Confirm the close calls. Every answer makes matching sharper.'],
  library: ['Library', 'Browse, search and review everything FaceVault has indexed.'],
  cleanup: ['Clean Up', 'Keep photos with your people. Safely clear the rest.'],
  trash: ['Vault Trash', 'Nothing is gone for good until you say so.'],
  people: ['People', 'Everyone you have enrolled, plus the faces discovered in your library.'],
  storage: ['Storage', 'Connect local folders and folders already synced from OneDrive, iCloud, Google Drive or Dropbox.'],
  settings: ['Settings', 'Recognition, privacy and app preferences.'],
};

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', icon: 'layout-dashboard' },
  { id: 'scan', label: 'Face Scan', icon: 'scan-face', accent: true },
  { id: 'my-photos', label: 'My Photos', icon: 'images', badge: 'me' },
  { id: 'review', label: 'Review', icon: 'badge-check', badge: 'review' },
  { id: 'library', label: 'Library', icon: 'library', badge: 'lib' },
  { id: 'cleanup', label: 'Clean Up', icon: 'sparkles' },
  { id: 'people', label: 'People', icon: 'users' },
  { id: 'trash', label: 'Vault Trash', icon: 'trash-2', badge: 'trash' },
  { id: 'storage', label: 'Storage', icon: 'cloud' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

const state = {
  appReady: false,
  info: null, dashboard: null, profile: null, index: { running: false, phase: 'idle', percent: 0 },
  page: null, pageCleanup: null, indexTick: null, routeToken: 0, pollBusy: false, pollTimer: null,
  lib: { filter: 'all', person_id: '', source_id: '', sort: 'newest', q: '', page: 1, pageSize: 60, data: null, loading: false, selecting: false, selected: new Set(), cluster: null, requestId: 0 },
  my: { filter: 'with_me', person_id: '', source_id: '', sort: 'newest', q: '', page: 1, pageSize: 60, data: null, loading: false, selecting: false, selected: new Set(), requestId: 0 },
  lightbox: null,
  welcomeOpen: false,
};

// ------------------------------------------------------------------ helpers shared with pages
function parseHash() {
  const raw = (location.hash || '').replace(/^#\/?/, '');
  const [pathPart, queryPart = ''] = raw.split('?');
  const page = (pathPart || 'overview').trim() || 'overview';
  let query = {};
  try { query = Object.fromEntries(new URLSearchParams(queryPart)); } catch { query = {}; }
  return { page, query };
}

function syncHash(page, params = {}) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, v);
  }
  const q = sp.toString();
  const target = `#/${page}${q ? `?${q}` : ''}`;
  if (location.hash !== target) history.replaceState(null, '', target);
}

function renderIndexPill(s) {
  const pill = $('#index-pill');
  if (!pill) return;
  if (!s || !s.running) { pill.hidden = true; pill.innerHTML = ''; return; }
  const pct = Math.round(Number(s.percent) || 0);
  const label = s.phase === 'listing' ? `Scanning ${esc(s.current_source || 'photos')}…` : `${s.processed || 0} / ${s.total || '…'} photos`;
  pill.hidden = false;
  pill.innerHTML = `<span class="spinner spinner-xs"></span><span class="pill-text">${label}</span><span class="pill-pct">${pct}%</span>`;
  pill.title = 'Scanning runs in the background. Open Overview for details.';
}

function setSidebarOpen(open) {
  $('#sidebar')?.classList.toggle('open', open);
  $('#sidebar-scrim')?.classList.toggle('show', open);
  document.body.classList.toggle('sidebar-open', open);
}

function updateNavCounts() {
  const dash = state.dashboard || {};
  const prof = state.profile || {};
  const counts = dash.counts || {};
  const summary = prof.summary || {};
  const values = {
    me: summary.with_me ?? counts.with_me ?? 0,
    review: summary.possible ?? counts.possible ?? 0,
    lib: counts.total ?? summary.total ?? 0,
    trash: dash.trash_items ?? 0,
  };
  $$('[data-badge]').forEach((el) => {
    const n = Number(values[el.dataset.badge] || 0);
    el.hidden = n <= 0;
    el.textContent = n > 999 ? '999+' : String(n);
  });
  const topScan = $('#top-scan-label');
  if (topScan) topScan.textContent = prof.any_enrolled ? 'Add a face' : 'Scan face';
}

function updateNav() {
  const page = state.page || 'overview';
  $$('.nav-item').forEach((el) => {
    const active = el.dataset.nav === page;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  });
  const meta = PAGE_META[page] || PAGE_META.overview;
  const title = $('#top-title'); const sub = $('#top-subtitle');
  if (title) title.textContent = meta[0];
  if (sub) sub.textContent = meta[1];
  document.title = `${meta[0]} · FaceVault`;
}

async function refreshCore() {
  const [dash, prof] = await Promise.all([api('/api/dashboard'), api('/api/profile')]);
  state.dashboard = dash; state.profile = prof; state.index = dash.index || state.index;
  updateNavCounts();
  return { dash, prof };
}

async function refreshAfterMutation() {
  try { await refreshCore(); } catch (err) { console.warn('refresh failed', err); }
  window.dispatchEvent(new CustomEvent('fv:photos-changed'));
}

async function startIndex({ sourceIds = null, force = false } = {}) {
  const body = { force: !!force };
  if (sourceIds && sourceIds.length) body.source_ids = sourceIds;
  const s = await api('/api/index/start', { method: 'POST', body });
  state.index = { ...s, percent: 0 };
  renderIndexPill(state.index);
  setTimeout(pollIndex, 150);
  return s;
}

async function pickFolder(title = 'Choose a photo folder') {
  try {
    const res = await api('/api/system/pick-folder', { method: 'POST', body: { title } });
    return res.path || null;
  } catch (err) { toast(err.message, 'error', 'Folder picker unavailable'); return null; }
}

async function openFolder(path) {
  if (!path) return;
  try { await api('/api/system/open', { method: 'POST', body: { path } }); }
  catch (err) { toast(err.message, 'warning', 'Could not open folder'); }
}

const ctx = {
  state, api, qs, updateNavCounts, refreshCore, refreshAfterMutation, startIndex, pickFolder, openFolder, syncHash,
  rerenderCurrentPage: (preserve = true) => rerenderCurrentPage(preserve),
};

// ------------------------------------------------------------------ shell & auth
function shellHTML() {
  const version = state.info?.version || '1.0.0';
  const initials = state.profile?.name ? esc(state.profile.name.trim().slice(0, 1).toUpperCase() || 'M') : 'M';
  return `
  <div class="app-shell">
    <div class="sidebar-scrim" id="sidebar-scrim"></div>
    <aside class="sidebar" id="sidebar" aria-label="Main navigation">
      <div class="brand">
        <img src="/static/icons/icon-64.png" alt="" class="brand-mark" width="44" height="44">
        <div class="brand-text"><strong>FaceVault</strong><span>Private photo finder</span></div>
        <button class="sidebar-close" id="sidebar-close" aria-label="Close menu">${icon('x')}</button>
      </div>
      <nav class="nav">
        <span class="nav-section-label">Workspace</span>
        ${NAV_ITEMS.map((it) => `
          <a class="nav-item ${it.accent ? 'nav-accent' : ''}" href="#/${it.id}" data-nav="${it.id}">
            <span class="nav-icon">${icon(it.icon)}</span><span class="nav-label">${it.label}</span>
            ${it.badge ? `<span class="nav-badge" data-badge="${it.badge}" hidden></span>` : ''}
            ${it.accent ? `<span class="nav-new">${icon('sparkles')}</span>` : ''}
          </a>`).join('')}
      </nav>
      <div class="sidebar-bottom">
        <div class="privacy-card">
          <div class="privacy-art">${icon('shield-check')}</div>
          <strong>Private by design</strong>
          <p>Face matching runs on this device. Your photos and face signature are never uploaded.</p>
          <div class="privacy-tags"><span>${icon('wifi-off')} Offline ready</span><span>${icon('lock')} On-device</span></div>
        </div>
        <div class="sidebar-foot"><span>FaceVault v${esc(version)}</span><span class="foot-dot"></span><span>Local &amp; synced</span></div>
      </div>
    </aside>
    <div class="main-wrap">
      <header class="topbar">
        <div class="topbar-left">
          <button class="icon-btn top-menu-btn" id="top-menu" aria-label="Open menu">${icon('menu')}</button>
          <div class="top-titles"><h1 id="top-title">Overview</h1><p id="top-subtitle">Your private photo universe at a glance.</p></div>
        </div>
        <div class="topbar-right">
          <button type="button" id="index-pill" class="index-pill" hidden></button>
          <a class="btn btn-gradient top-scan-btn" href="#/scan">${icon('scan-face')}<span id="top-scan-label">Scan face</span></a>
          <button class="top-avatar" id="top-avatar" title="Your people" aria-label="Open your people">${initials}</button>
        </div>
      </header>
      <main id="page" class="page" tabindex="-1"></main>
    </div>
  </div>`;
}

function bindShell() {
  const close = () => setSidebarOpen(false);
  $('#sidebar-scrim')?.addEventListener('click', close);
  $('#sidebar-close')?.addEventListener('click', close);
  $('#top-menu')?.addEventListener('click', () => setSidebarOpen(true));
  $('#top-avatar')?.addEventListener('click', () => { close(); mountPeopleSwitcher(); });
  $('#index-pill')?.addEventListener('click', () => { close(); if (state.page !== 'overview') location.hash = '#/overview'; });
  $$('.nav-item').forEach((a) => a.addEventListener('click', close));
}

function showAuthGate(message = '') {
  state.appReady = false;
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  closeLightbox();
  const gate = document.getElementById('auth-gate');
  if (!gate) return;
  gate.hidden = false;
  gate.classList.remove('gate-hide');
  const err = $('#gate-error', gate);
  if (err) { err.textContent = message; err.hidden = !message; }
  const input = $('#gate-key', gate);
  setTimeout(() => { try { input?.focus(); } catch { /* noop */ } }, 80);
}

function hideAuthGate() {
  const gate = document.getElementById('auth-gate');
  if (gate) { gate.classList.add('gate-hide'); setTimeout(() => { gate.hidden = true; }, 260); }
}

function bindAuthGate() {
  const form = $('#gate-form');
  if (!form) return;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = $('#gate-key'); const btn = $('#gate-submit'); const err = $('#gate-error');
    const key = (input.value || '').trim();
    if (!key) { err.textContent = 'Enter the access key shown in the FaceVault console.'; err.hidden = false; return; }
    setButtonLoading(btn, true, 'Unlocking…');
    try {
      await api('/api/auth/login', { method: 'POST', body: { key } });
      err.hidden = true;
      hideAuthGate();
      await initApp();
    } catch (e) {
      err.textContent = e.message || 'That access key is not correct.';
      err.hidden = false;
      setButtonLoading(btn, false);
      input.select();
    }
  });
}

async function boot() {
  setUnauthorizedHandler(() => showAuthGate('Your session expired. Enter the access key to continue.'));
  bindAuthGate();
  try {
    const auth = await api('/api/auth/status');
    if (auth.auth_required && !auth.authenticated) { showAuthGate(); return; }
    hideAuthGate();
    await initApp();
  } catch (err) {
    const app = document.getElementById('app');
    if (app) app.innerHTML = `<div class="boot-error"><img src="/static/icons/icon-512.png" alt="" width="72" height="72"><h1>FaceVault couldn't start</h1><p>${esc(err.message || 'Unknown error')}</p><button class="btn btn-primary" onclick="location.reload()">${icon('refresh-cw')}<span>Try again</span></button></div>`;
    refreshIcons(app);
  }
}

async function initApp() {
  try {
    const [info, dash, prof] = await Promise.all([api('/api/system/info'), api('/api/dashboard'), api('/api/profile')]);
    state.info = info; state.dashboard = dash; state.profile = prof; state.index = dash.index || { running: false, phase: 'idle' };
    const app = document.getElementById('app');
    app.innerHTML = shellHTML();
    bindShell();
    updateNavCounts();
    renderIndexPill(state.index);
    state.appReady = true;
    startIndexPolling();
    await handleRoute({ initial: true });
    const { page, query } = parseHash();
    if (page === 'overview' && !Object.keys(query).length && !(dash.sources || []).length && !prof.any_enrolled && !localStorage.getItem('fv_onboarded')) {
      setTimeout(() => { if (!isModalOpen()) showWelcome(); }, 520);
    }
  } catch (err) {
    if (err?.status === 401) { showAuthGate(); return; }
    const app = document.getElementById('app');
    if (app) app.innerHTML = `<div class="boot-error"><img src="/static/icons/icon-512.png" alt="" width="72" height="72"><h1>Could not load FaceVault</h1><p>${esc(err.message || 'Unknown error')}</p><button class="btn btn-primary" onclick="location.reload()">${icon('refresh-cw')}<span>Reload</span></button></div>`;
    refreshIcons(app);
  }
}

// ------------------------------------------------------------------ routing
async function handleRoute({ initial = false, preserveScroll = false } = {}) {
  if (!state.appReady) return;
  const token = ++state.routeToken;
  const { page: rawPage, query } = parseHash();
  const page = PAGE_META[rawPage] ? rawPage : 'overview';
  if (page !== rawPage) history.replaceState(null, '', `#/${page}`);
  const changed = state.page !== page;
  if (changed) {
    try { state.pageCleanup?.(); } catch { /* noop */ }
    state.pageCleanup = null; state.indexTick = null;
    closeLightbox();
    setSidebarOpen(false);
  }
  state.page = page;
  if (page === 'library' || page === 'my-photos') {
    const store = page === 'library' ? state.lib : state.my;
    if (page === 'library') {
      if (query.cluster) store.cluster = { id: query.cluster, name: query.name || 'Person' };
      else if (changed) store.cluster = null;
      store.filter = query.filter || 'all';
      if (changed) { store.selecting = false; store.selected = new Set(); store.q = ''; store.source_id = ''; store.person_id = query.person || ''; }
      else if (query.person !== undefined) store.person_id = query.person;
      if (query.q !== undefined) store.q = query.q;
    } else {
      store.filter = query.filter === 'possible' ? 'possible' : 'with_me';
      if (changed) { store.q = ''; store.source_id = ''; store.person_id = query.person || ''; }
      else if (query.person !== undefined) store.person_id = query.person;
      if (query.q !== undefined) store.q = query.q;
    }
    store.page = 1;
  }
  updateNav();
  const pageEl = document.getElementById('page');
  if (!pageEl) return;
  if (!preserveScroll) window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  // Every page renders into a fresh detached container so stale async loads can never
  // overwrite the current page, and per-page event listeners vanish with the container.
  const view = document.createElement('div');
  view.className = 'page-view';
  if (page === 'scan') {
    document.body.classList.add('scan-page-active');
    pageEl.replaceChildren(view);
    const cleanup = await mountScanPage(view, { query, onProfileChange: async () => { try { await refreshCore(); } catch { /* noop */ } } });
    if (token !== state.routeToken) { try { cleanup?.(); } catch { /* noop */ } return; }
    state.pageCleanup = cleanup;
    return;
  }
  pageEl.innerHTML = `<div class="page-loading"><span class="spinner spinner-lg"></span><span>Loading ${esc(PAGE_META[page][0])}…</span></div>`;
  try {
    if (page === 'overview') await loadOverview(view, ctx);
    else if (page === 'my-photos') await loadMyPhotos(view, ctx);
    else if (page === 'review') await loadReview(view, ctx);
    else if (page === 'library') await loadLibrary(view, ctx);
    else if (page === 'cleanup') await loadCleanup(view, ctx);
    else if (page === 'trash') await loadTrash(view, ctx);
    else if (page === 'people') await loadPeople(view, ctx);
    else if (page === 'storage') await loadStorage(view, ctx);
    else if (page === 'settings') await loadSettings(view, ctx);
    if (token !== state.routeToken) {
      try { state.pageCleanup?.(); } catch { /* noop */ }
      return;
    }
    pageEl.replaceChildren(view);
    refreshIcons(view);
  } catch (err) {
    if (err?.status === 401) return;
    if (token !== state.routeToken) return;
    try { state.pageCleanup?.(); } catch { /* noop */ }
    state.pageCleanup = null;
    pageEl.innerHTML = emptyState({ iconName: 'cloud-off', title: 'Could not load this page', text: esc(err.message || 'Unknown error'), action: '<button class="btn btn-primary" onclick="location.reload()">Reload</button>' });
    refreshIcons(pageEl);
  }
}

async function rerenderCurrentPage(preserveScroll = true) {
  const y = window.scrollY;
  closeLightbox();
  await handleRoute({ initial: false, preserveScroll: true });
  if (preserveScroll) requestAnimationFrame(() => window.scrollTo(0, y));
}

// ------------------------------------------------------------------ index polling
function startIndexPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(pollIndex, 1300);
  setTimeout(pollIndex, 250);
}

async function pollIndex() {
  if (state.pollBusy || !state.appReady) return;
  state.pollBusy = true;
  try {
    const s = await api('/api/index/status');
    const wasRunning = Boolean(state.index?.running);
    state.index = s;
    renderIndexPill(s);
    try { state.indexTick?.(s); } catch { /* noop */ }
    if (wasRunning && !s.running) await handleIndexFinished(s);
  } catch { /* keep polling quietly */ }
  finally { state.pollBusy = false; }
}

async function handleIndexFinished(s) {
  try { await refreshCore(); } catch { /* noop */ }
  window.dispatchEvent(new CustomEvent('fv:index-finished', { detail: s }));
  if (s.phase === 'done') {
    const bits = [];
    if (s.added) bits.push(`${s.added} new`);
    if (s.updated) bits.push(`${s.updated} updated`);
    if (s.errors) bits.push(`${s.errors} couldn't be read`);
    if (!bits.length) bits.push('Everything was already up to date');
    toast(bits.join(' · '), s.errors ? 'warning' : 'success', 'Scan complete');
  } else if (s.phase === 'cancelled') {
    toast('Your progress is saved. Resume anytime.', 'info', 'Scan stopped');
  } else if (s.phase === 'error') {
    toast(s.message || 'The scan ran into a problem.', 'error', 'Scan failed');
  }
  if (['overview', 'my-photos', 'review', 'library', 'people', 'storage', 'cleanup', 'settings'].includes(state.page)) {
    await rerenderCurrentPage(true);
  }
}

// ------------------------------------------------------------------ lightbox
let lightboxKeyHandler = null;

function lbKeyHandler(ev) {
  if (!state.lightbox) return;
  if (isModalOpen()) return;
  if (ev.key === 'Escape') { ev.preventDefault(); closeLightbox(); }
  else if (ev.key === 'ArrowRight') { ev.preventDefault(); navigateLightbox(1); }
  else if (ev.key === 'ArrowLeft') { ev.preventDefault(); navigateLightbox(-1); }
}

function openLightbox(items, index = 0) {
  if (!items || !items.length) return;
  closeLightbox();
  document.body.classList.add('lightbox-open');
  state.lightbox = { items: items.slice(), index: Math.max(0, Math.min(items.length - 1, Number(index) || 0)), detail: null, loading: true, error: null, token: 0 };
  lightboxKeyHandler = lbKeyHandler;
  document.addEventListener('keydown', lightboxKeyHandler);
  renderLightbox();
  loadLightboxDetail();
}

function closeLightbox() {
  if (!state.lightbox) return;
  state.lightbox = null;
  const root = document.getElementById('lightbox-root');
  if (root) root.innerHTML = '';
  document.body.classList.remove('lightbox-open');
  if (lightboxKeyHandler) { document.removeEventListener('keydown', lightboxKeyHandler); lightboxKeyHandler = null; }
}

function navigateLightbox(delta) {
  const lb = state.lightbox;
  if (!lb || lb.items.length < 2) return;
  lb.index = (lb.index + delta + lb.items.length) % lb.items.length;
  lb.detail = null; lb.loading = true; lb.error = null;
  renderLightbox();
  loadLightboxDetail();
}

async function loadLightboxDetail() {
  const lb = state.lightbox;
  if (!lb) return;
  const myToken = ++lb.token;
  const id = lb.items[lb.index].id;
  try {
    const detail = await api(`/api/photos/${encodeURIComponent(id)}`);
    if (!state.lightbox || state.lightbox !== lb || lb.token !== myToken) return;
    lb.detail = detail; lb.loading = false; lb.error = null;
    renderLightbox();
    // Preload neighbours for instant browsing.
    for (const d of [-1, 1]) {
      const n = lb.items[(lb.index + d + lb.items.length) % lb.items.length];
      if (n) { const img = new Image(); img.src = `/api/photos/${encodeURIComponent(n.id)}/preview`; }
    }
  } catch (err) {
    if (!state.lightbox || state.lightbox !== lb || lb.token !== myToken) return;
    lb.loading = false; lb.error = err.message || 'Could not load this photo'; lb.detail = null;
    renderLightbox();
  }
}

function renderLightbox() {
  const lb = state.lightbox;
  const root = document.getElementById('lightbox-root');
  if (!lb || !root) return;
  const item = lb.items[lb.index];
  const d = lb.detail;
  const primary = d?.primary_person || null;
  const displayCls = d?.display_classification || d?.classification || item.classification;
  const primaryStrong = primary?.classification === 'with_person';
  const primaryPossible = primary?.classification === 'possible_person';
  let info = classInfo(displayCls);
  if (primary) {
    const who = primary.is_owner ? 'you' : primary.name;
    info = primaryStrong
      ? { label: `With ${who}`, tone: 'mint', icon: 'user-check' }
      : { label: `Maybe ${who}`, tone: 'amber', icon: 'circle-help' };
  }
  const pct = scorePct(d?.display_score ?? d?.score ?? item.score);
  const tone = primaryStrong ? 'mint' : (primaryPossible ? 'amber' : (displayCls === 'with_me' ? 'mint' : (displayCls === 'possible' ? 'amber' : 'slate')));
  const imageSrc = `/api/photos/${encodeURIComponent(item.id)}/preview`;
  const faces = (d?.faces || []).map((f) => {
    const top = (f.matches && f.matches[0]) || null;
    const strong = Boolean(top && top.classification === 'strong');
    const color = top?.color || '#35E0AE';
    const label = top ? `${top.is_owner ? 'You' : top.name} · ${Math.round(top.score * 100)}%` : 'Face';
    return `<span class="lb-face-box ${strong ? 'is-match' : ''}" style="left:${(f.x * 100).toFixed(2)}%;top:${(f.y * 100).toFixed(2)}%;width:${(f.w * 100).toFixed(2)}%;height:${(f.h * 100).toFixed(2)}%;--person-color:${esc(color)}" title="${esc(label)}">
      ${strong ? `<em>${esc(top.is_owner ? 'You' : top.name)} ${Math.round(top.score * 100)}%</em>` : ''}
    </span>`;
  }).join('');
  const profileName = esc(d?.profile_name || state.profile?.name || 'you');
  const primaryName = primary ? esc(primary.is_owner ? (d?.profile_name || state.profile?.name || 'you') : primary.name) : profileName;
  let scoreCopy = '';
  if (d) {
    if (displayCls === 'with_me') scoreCopy = `Strong similarity to ${primaryName}'s face signature.`;
    else if (displayCls === 'possible') scoreCopy = `Some similarity to ${primaryName}, but below the strong-match threshold. Worth a quick look.`;
    else if (displayCls === 'no_face') scoreCopy = `No face was detected in this image.`;
    else if (displayCls === 'without_me') scoreCopy = `No enrolled person matched this photo.`;
    else scoreCopy = 'Scan a face to classify this photo.';
  }
  const people = d?.people || [];
  const peopleSection = d ? `<div class="lb-section">
    <h4>People in this photo <span>${people.length}</span></h4>
    ${people.length ? `<div class="lb-people">${people.map((p) => `<span class="lb-person ${p.classification === 'with_person' ? 'is-strong' : 'is-possible'}" style="--person-color:${esc(p.color || '#534CF5')}">
      <i></i><strong>${esc(p.is_owner ? 'You' : p.name)}</strong><em>${p.classification === 'with_person' ? 'Match' : 'Maybe'} · ${Math.round((p.score || 0) * 100)}%</em>
    </span>`).join('')}</div>` : `<p class="lb-no-people">No enrolled person matched this photo.</p>`}
  </div>` : '';
  const metaRows = d ? [
    ['Source', `${providerInfo(d.source_provider).label} · ${esc(d.source_name)}`],
    ['Taken', fmtDateTime(d.taken_at)],
    ['Dimensions', d.width && d.height ? `${d.width} × ${d.height}` : '—'],
    ['File size', fmtBytes(d.size)],
    ['Format', esc((d.ext || '').replace('.', '').toUpperCase() || 'Image')],
    ['Faces found', String(d.face_count ?? 0)],
    ['Folder', `<span class="mono ellipsis" title="${esc(d.rel_path || '')}">${esc(d.rel_path || '—')}</span>`],
  ].map(([k, v]) => `<div class="meta-row"><dt>${k}</dt><dd>${v}</dd></div>`).join('') : '';
  const trashBtn = d && !d.missing ? `<button type="button" class="btn btn-danger-soft btn-block" data-lb-trash>${icon('trash-2')}<span>Move to Vault Trash</span></button>` : '';
  root.innerHTML = `
  <div class="lightbox" role="dialog" aria-modal="true" aria-label="Photo viewer">
    <header class="lb-head">
      <div class="lb-head-info">
        <span class="badge badge-${info.tone}">${icon(info.icon)}<span>${info.label}</span></span>
        <strong class="lb-filename">${esc(d?.filename || item.filename)}</strong>
      </div>
      <div class="lb-head-actions">
        <span class="lb-counter">${lb.index + 1} <span>/</span> ${lb.items.length}</span>
        <button type="button" class="icon-btn lb-close" data-lb-close aria-label="Close viewer">${icon('x')}</button>
      </div>
    </header>
    <div class="lb-body">
      <div class="lb-media" id="lb-media">
        ${lb.items.length > 1 ? `<button type="button" class="lb-nav lb-prev" data-lb-prev aria-label="Previous photo">${icon('chevron-left')}</button>` : ''}
        <div class="lb-image-wrap">
          <img src="${imageSrc}" alt="${esc(d?.filename || item.filename)}" draggable="false" id="lb-image">
          ${faces}
          ${(!lb.detail && lb.loading) ? `<div class="lb-loading"><span class="spinner spinner-lg"></span><span>Loading photo…</span></div>` : ''}
          ${lb.error ? `<div class="lb-loading"><span class="lb-error-icon">${icon('image-off')}</span><span>${esc(lb.error)}</span></div>` : ''}
        </div>
        ${lb.items.length > 1 ? `<button type="button" class="lb-nav lb-next" data-lb-next aria-label="Next photo">${icon('chevron-right')}</button>` : ''}
      </div>
      <aside class="lb-panel">
        <div class="lb-score-card">
          ${scoreRing(d?.display_score ?? d?.score ?? item.score, tone)}
          <div class="lb-score-copy">
            <span class="eyebrow">${pct !== null ? 'Match strength' : 'Not classified'}</span>
            <h3>${esc(d?.match_label || info.label)}</h3>
            <p>${d ? scoreCopy : 'Checking this photo…'}</p>
          </div>
        </div>
        ${peopleSection}
        ${(d?.faces || []).length ? `<div class="lb-section">
          <h4>Faces in this photo <span>${d.faces.length}</span></h4>
          <div class="lb-face-strip">
            ${d.faces.map((f) => {
              const top = (f.matches && f.matches[0]) || null;
              const strong = Boolean(top && top.classification === 'strong');
              const title = top ? `${top.is_owner ? 'You' : top.name} · ${Math.round(top.score * 100)}%` : 'No enrolled person matched';
              return `<button type="button" class="lb-face ${strong ? 'is-match' : ''}" data-lb-face="${esc(f.id)}" style="--person-color:${esc(top?.color || '#2ED3A5')}" title="${esc(title)} · click to assign">
                <img src="/api/faces/${encodeURIComponent(f.id)}/thumb" alt="" loading="lazy">
                <span>${top ? `${esc(top.is_owner ? 'You' : top.name)} ${Math.round(top.score * 100)}%` : '—'}</span>
              </button>`;
            }).join('')}
          </div>
          <p class="lb-face-hint">${icon('info')} Click a face to confirm it or assign it to another person.</p>
        </div>` : ''}
        <div class="lb-section lb-meta-section">
          <h4>Photo details</h4>
          ${d ? `<dl class="meta-list">${metaRows}</dl>` : `<div class="lb-meta-loading"><span class="spinner spinner-sm"></span></div>`}
        </div>
        <div class="lb-actions">
          ${d ? `<div class="lb-actions-row">
            <a class="btn btn-ghost btn-sm" href="/api/photos/${encodeURIComponent(d.id)}/image?download=1">${icon('download')}<span>Download</span></a>
            ${state.info?.local_mode && d.source_kind === 'local' ? `<button type="button" class="btn btn-ghost btn-sm" data-lb-reveal>${icon('folder-open')}<span>Show in folder</span></button>` : ''}
          </div>` : ''}
          ${trashBtn}
        </div>
      </aside>
    </div>
  </div>`;
  refreshIcons(root);
  $('[data-lb-close]', root)?.addEventListener('click', closeLightbox);
  $('[data-lb-prev]', root)?.addEventListener('click', () => navigateLightbox(-1));
  $('[data-lb-next]', root)?.addEventListener('click', () => navigateLightbox(1));
  $('[data-lb-reveal]', root)?.addEventListener('click', () => api('/api/system/open', { method: 'POST', body: { path: d.path, reveal: true } }).catch((e) => toast(e.message, 'warning')));
  $('[data-lb-trash]', root)?.addEventListener('click', trashLightboxPhoto);
  $$('[data-lb-face]', root).forEach((btn) => btn.addEventListener('click', () => assignLightboxFace(btn.dataset.lbFace)));
  $('.lb-media', root)?.addEventListener('click', (ev) => { if (ev.target.classList.contains('lb-media')) closeLightbox(); });
}

async function assignLightboxFace(faceId) {
  const lb = state.lightbox;
  if (!lb || !lb.detail || !faceId) return;
  const d = lb.detail;
  const people = (state.profile?.people || []).filter((p) => p.enrolled);
  const rows = people.map((p) => `<button type="button" class="assign-person-row" data-assign-person="${esc(p.id)}">
    ${personAvatar(p, 'person-avatar-lg')}
    <span class="assign-person-copy"><strong>${esc(p.name)}${p.is_owner ? ' <em>you</em>' : ''}</strong><span>${p.sample_count} sample${p.sample_count === 1 ? '' : 's'} · ${p.photo_count || 0} photos</span></span>
    ${icon('arrow-right')}
  </button>`).join('');
  openModal({
    title: 'Who is this face?', subtitle: 'Confirming adds this face as a new sample for that person.', iconName: 'user-check', size: 'sm',
    body: `<div class="assign-person-list">${rows || '<p class="muted">No enrolled people yet.</p>'}</div>
      <button type="button" class="btn btn-ghost btn-block assign-new-person" data-assign-new>${icon('user-plus')}<span>New person…</span></button>`,
    footer: '<button class="btn btn-ghost" data-modal-close>Cancel</button>',
    onMount: ({ card, close }) => {
      card.querySelectorAll('[data-assign-person]').forEach((btn) => btn.addEventListener('click', async () => {
        const personId = btn.dataset.assignPerson;
        setButtonLoading(btn, true, 'Saving…');
        try {
          const res = await api('/api/feedback', { method: 'POST', body: { person_id: personId, photo_id: d.id, face_id: faceId, label: 'confirm' } });
          close(undefined);
          toast(res.already_confirmed ? 'This face is already assigned to that person.' : `Added as a new sample for ${res.person.name}. Matching updated.`, 'success', 'Face assigned');
          await ctx.refreshAfterMutation();
          await loadLightboxDetail();
        } catch (err) {
          toast(err.message || 'Could not assign that face.', 'error');
          setButtonLoading(btn, false);
        }
      }));
      $('[data-assign-new]', card)?.addEventListener('click', async () => {
        const name = await promptDialog({ title: 'New person', label: 'Their name', placeholder: 'e.g. Mom, Alex, Priya', confirmLabel: 'Create & assign', maxLength: 40, iconName: 'user-plus' });
        if (name === null) return;
        if (!name.trim()) { toast('Enter a name for this person.', 'warning'); return; }
        try {
          const person = await api('/api/people', { method: 'POST', body: { name: name.trim() } });
          const res = await api('/api/feedback', { method: 'POST', body: { person_id: person.id, photo_id: d.id, face_id: faceId, label: 'confirm' } });
          close(undefined);
          toast(`${person.name} is enrolled with this face as the first sample.`, 'success', 'Person added');
          await ctx.refreshAfterMutation();
          await loadLightboxDetail();
        } catch (err) { toast(err.message || 'Could not create that person.', 'error'); }
      });
    },
  });
}

async function trashLightboxPhoto() {
  const lb = state.lightbox;
  if (!lb || !lb.detail) return;
  const d = lb.detail;
  const note = 'The file moves to Vault Trash inside FaceVault — not permanent deletion. Synced folders (OneDrive, iCloud, Google Drive) will reflect the removal.';
  const ok = await confirmDialog({
    title: 'Move this photo to Vault Trash?', iconName: 'trash-2', tone: 'danger', confirmLabel: 'Move to Trash',
    message: `<strong>${esc(d.filename)}</strong><br>${esc(note)}`,
    details: `<span>${icon('rotate-ccw')} Restore it anytime from Vault Trash until you empty the trash.</span>`,
  });
  if (!ok) return;
  const btn = document.querySelector('[data-lb-trash]');
  setButtonLoading(btn, true, 'Moving…');
  try {
    const res = await api('/api/cleanup/execute', { method: 'POST', body: { options: { photo_ids: [d.id] }, expected_count: 1 } });
    if (res.moved) {
      toast('Moved to Vault Trash. You can restore it anytime.', 'success');
      await ctx.refreshAfterMutation();
      if (state.page === 'scan') {
        window.dispatchEvent(new CustomEvent('fv:photos-changed'));
        closeLightbox();
      } else {
        await rerenderCurrentPage(true);
      }
    } else {
      toast(res.failed?.[0]?.error || 'Nothing was moved.', 'error');
      setButtonLoading(btn, false);
    }
  } catch (err) {
    toast(err.message, 'error', 'Could not move photo');
    if (document.body.contains(btn)) setButtonLoading(btn, false);
  }
}

function mountPeopleSwitcher() {
  const info = state.profile;
  if (!info) return;
  const people = info.people || [];
  const rows = people.map((p) => `<div class="people-switch-row">
    ${personAvatar(p, 'person-avatar-lg')}
    <div class="people-switch-copy">
      <strong>${esc(p.name)}${p.is_owner ? ' <em>you</em>' : ''}</strong>
      <span>${p.enrolled ? `${p.sample_count} sample${p.sample_count === 1 ? '' : 's'} · ${p.photo_count || 0} photo${p.photo_count === 1 ? '' : 's'}` : 'Not scanned yet'}</span>
    </div>
    <div class="people-switch-actions">
      <a class="btn btn-ghost btn-sm" href="#/scan?person=${encodeURIComponent(p.id)}" data-modal-close>${icon('scan-face')}<span>${p.enrolled ? 'Add sample' : 'Scan'}</span></a>
      ${p.enrolled ? `<a class="btn btn-ghost btn-sm" href="#/my-photos?person=${encodeURIComponent(p.id)}" data-modal-close>${icon('images')}<span>Photos</span></a>` : ''}
    </div>
  </div>`).join('');
  openModal({
    title: 'Your people', subtitle: `${people.filter((p) => p.enrolled).length} enrolled · add as many people as you like`, iconName: 'users', size: 'md',
    body: `<div class="people-switch-list">${rows || '<p class="muted">No people yet.</p>'}</div>
      <p class="muted small people-switch-hint">${icon('info')} Each person has their own private face signature. A photo can match several people at once.</p>`,
    footer: `<button class="btn btn-ghost" data-modal-close>Close</button><a class="btn btn-primary" href="#/scan?add=1" data-modal-close>${icon('user-plus')}<span>Add a person</span></a>`,
  });
}

// ------------------------------------------------------------------ welcome / onboarding
async function showWelcome() {
  if (state.welcomeOpen) return;
  state.welcomeOpen = true;
  let step = 1;
  let selected = new Set();
  let discovered = [];
  let loadingSources = false;
  let working = false;

  function finish() {
    localStorage.setItem('fv_onboarded', '1');
    state.welcomeOpen = false;
  }

  function mount() {
    openModal({
      size: 'lg', className: 'welcome-modal', closable: true, onClose: () => { state.welcomeOpen = false; },
      body: `<div id="welcome-content"></div>`,
    });
    const content = $('#welcome-content');
    if (step === 1) renderStep1(content); else renderStep2(content);
  }

  function dots() {
    return `<div class="welcome-dots"><span class="${step >= 1 ? 'on' : ''}"></span><span class="${step >= 2 ? 'on' : ''}"></span></div>`;
  }

  function renderStep1(el) {
    el.innerHTML = `
      <div class="welcome-hero">
        <button class="welcome-skip" data-welcome-skip>Skip tour ${icon('x')}</button>
        <div class="welcome-art">
          <div class="welcome-orbit orbit-a"></div><div class="welcome-orbit orbit-b"></div>
          <div class="welcome-avatar"><img src="/static/icons/icon-512.png" alt=""></div>
          <span class="float-chip chip-a">${icon('cloud')} OneDrive</span>
          <span class="float-chip chip-b">${icon('cloud-sun')} iCloud</span>
          <span class="float-chip chip-c">${icon('hard-drive')} This PC</span>
          <span class="float-chip chip-d">${icon('triangle')} Google Drive</span>
        </div>
        <div class="welcome-copy">
          <span class="eyebrow light">Welcome to FaceVault</span>
          <h2>Every photo of your people,<br><em>found in seconds.</em></h2>
          <p>Scan yourself, family and friends once. FaceVault searches this PC and your synced OneDrive, iCloud, Google Drive or Dropbox folders — then finds everyone in every photo.</p>
          <ul class="welcome-points">
            <li>${icon('users')}<span><strong>Multiple people, one library.</strong> Enroll as many faces as you like and see who is in each photo.</span></li>
            <li>${icon('shield-check')}<span><strong>100% on-device matching.</strong> No accounts, no uploads, no cloud AI.</span></li>
            <li>${icon('rotate-ccw')}<span><strong>Safe by default.</strong> Nothing is deleted without your review, and trash is restorable.</span></li>
          </ul>
          <div class="welcome-actions">
            <button class="btn btn-light btn-lg" data-welcome-next>${icon('sparkles')}<span>Set up my vault</span>${icon('arrow-right')}</button>
            <button class="btn btn-ghost-light btn-lg" data-welcome-skip>I'll explore first</button>
          </div>
          ${dots()}
        </div>
      </div>`;
    refreshIcons(el);
    $('[data-welcome-next]', el)?.addEventListener('click', () => { step = 2; mount(); });
    $$('[data-welcome-skip]', el).forEach((b) => b.addEventListener('click', () => { finish(); closeModal(); }));
  }

  async function renderStep2(el) {
    el.innerHTML = `
      <div class="welcome-step2">
        <div class="welcome-step2-head">
          <span class="eyebrow">Step 2 of 2 · Your photos</span>
          <h2>Where do your photos live?</h2>
          <p>Pick the folders you want FaceVault to search. You can add more anytime in Storage.</p>
        </div>
        <div id="welcome-locations" class="welcome-locations"><div class="welcome-loading"><span class="spinner"></span><span>Looking for photo folders on this computer…</span></div></div>
        <div class="welcome-add-row">
          ${state.info?.local_mode ? `<button type="button" class="btn btn-ghost" id="welcome-browse">${icon('folder-open')}<span>Browse for another folder</span></button>` : `<div class="welcome-path-add"><input class="input" id="welcome-path-input" placeholder="Folder path on the server, e.g. /data/photos"><button type="button" class="btn btn-ghost" id="welcome-path-add">Add</button></div>`}
          <span class="welcome-rclone-hint">${icon('folder-sync')} Synced OneDrive, iCloud, Google Drive or Dropbox folders work too — just add them above.</span>
        </div>
        <div id="welcome-extra"></div>
        <div class="welcome-foot">
          <button class="btn btn-ghost" id="welcome-back">${icon('arrow-left')}<span>Back</span></button>
          <div class="welcome-foot-right">
            <button class="btn btn-ghost" data-welcome-skip>Skip for now</button>
            <button class="btn btn-primary btn-lg" id="welcome-add" disabled>${icon('scan-face')}<span>Add &amp; continue to face scan</span></button>
          </div>
        </div>
        <div class="welcome-dots center"><span class="on"></span><span class="on"></span></div>
      </div>`;
    refreshIcons(el);
    const listEl = $('#welcome-locations', el);
    const addBtn = $('#welcome-add', el);
    $('#welcome-back', el).addEventListener('click', () => { step = 1; mount(); });
    $$('[data-welcome-skip]', el).forEach((b) => b.addEventListener('click', () => { finish(); closeModal(); }));
    $('[data-welcome-storage]', el)?.addEventListener('click', () => { finish(); closeModal(); });

    function updateAddBtn() {
      const n = selected.size;
      addBtn.disabled = n === 0 || working;
      addBtn.innerHTML = working ? `<span class="spinner spinner-sm"></span><span>Adding…</span>` : `${icon('scan-face')}<span>${n ? `Add ${n} source${n === 1 ? '' : 's'} & continue` : 'Choose at least one source'}</span>`;
      refreshIcons(addBtn);
    }

    function drawLocations() {
      if (!discovered.length) {
        listEl.innerHTML = `<div class="welcome-empty">${icon('folder-search')}<strong>No synced photo folders found yet</strong><span>Browse for a folder with your photos, or add a synced OneDrive, iCloud, Google Drive or Dropbox folder in Storage.</span></div>`;
        return;
      }
      listEl.innerHTML = discovered.slice(0, 8).map((d) => {
        const p = providerInfo(d.provider);
        const dis = d.already_added;
        const checked = selected.has(d.path);
        return `<button type="button" class="loc-card ${checked ? 'selected' : ''} ${dis ? 'disabled' : ''}" data-loc="${esc(d.path)}" ${dis ? 'disabled' : ''}>
          <span class="loc-icon tone-${p.tone}">${icon(p.icon)}</span>
          <span class="loc-copy"><strong>${esc(d.label)}${d.provider === 'local' ? ` · ${esc(d.name)}` : ''}</strong><span class="loc-path" title="${esc(d.path)}">${esc(d.path)}</span><span class="loc-meta">${d.already_added ? 'Already connected' : `${d.photo_count}${d.truncated ? '+' : ''} photo${d.photo_count === 1 ? '' : 's'} found`}</span></span>
          <span class="loc-check">${dis ? icon('check') : (checked ? icon('check') : icon('plus'))}</span>
        </button>`;
      }).join('');
      $$('.loc-card', listEl).forEach((b) => b.addEventListener('click', () => {
        if (b.disabled) return;
        const path = b.dataset.loc;
        if (selected.has(path)) selected.delete(path); else selected.add(path);
        drawLocations(); updateAddBtn();
      }));
    }

    async function loadSources() {
      try {
        const data = await api('/api/sources?refresh=true');
        discovered = data.discovered || [];
        discovered.forEach((d) => { if (d.already_added && d.photo_count > 0) selected.add(d.path); });
        drawLocations(); updateAddBtn();
      } catch (err) {
        listEl.innerHTML = `<div class="welcome-empty">${icon('circle-alert')}<strong>Couldn't scan for folders</strong><span>${esc(err.message)}</span></div>`;
      }
    }
    updateAddBtn();
    loadSources();

    $('#welcome-browse', el)?.addEventListener('click', async () => {
      const path = await pickFolder('Choose a folder with your photos');
      if (!path) return;
      const extra = $('#welcome-extra', el);
      extra.innerHTML = `<div class="welcome-picked">${icon('folder')}<span class="ellipsis" title="${esc(path)}">${esc(path)}</span><button type="button" class="icon-btn icon-btn-sm" id="welcome-unpick" aria-label="Remove folder">${icon('x')}</button></div>`;
      refreshIcons(extra);
      selected.clear(); selected.add(path);
      discovered = discovered.filter((d) => d.path !== path);
      drawLocations(); updateAddBtn();
      $('#welcome-unpick', extra)?.addEventListener('click', () => { selected.delete(path); extra.innerHTML = ''; updateAddBtn(); });
    });

    $('#welcome-path-add', el)?.addEventListener('click', () => {
      const input = $('#welcome-path-input', el); const path = (input.value || '').trim();
      if (!path) { toast('Enter a folder path first.', 'warning'); return; }
      discovered = discovered.filter((d) => d.path !== path);
      discovered.unshift({ provider: 'local', label: 'Folder', path, name: path.split(/[\\/]/).filter(Boolean).pop() || path, photo_count: 0, truncated: false, already_added: false });
      selected.clear(); selected.add(path);
      discovered.forEach((d, i) => { const c = listEl.querySelector(`[data-loc="${CSS.escape(d.path)}"]`); if (c) c.classList.toggle('selected', selected.has(d.path)); });
      drawLocations(); updateAddBtn();
    });

    addBtn.addEventListener('click', async () => {
      if (!selected.size || working) return;
      working = true; updateAddBtn();
      let added = 0; const errors = [];
      for (const path of selected) {
        const d = discovered.find((x) => x.path === path);
        try {
          await api('/api/sources', { method: 'POST', body: { kind: 'local', path, name: d?.label && d?.provider !== 'local' ? (d.provider === 'local' ? `${d.label} · ${d.name}` : d.name || d.label) : (d?.name || undefined), provider: d?.provider || 'local' } });
          added += 1;
        } catch (err) { errors.push(err.message); }
      }
      if (!added) { working = false; updateAddBtn(); toast(errors[0] || 'Could not add those folders.', 'error'); return; }
      try { await startIndex(); } catch (err) { if (err.status !== 409) console.warn(err); }
      finish();
      closeModal();
      await refreshCore().catch(() => {});
      if (errors.length) toast(errors[0], 'warning', 'Some folders could not be added');
      toast(`${added} folder${added === 1 ? '' : 's'} added. Indexing started in the background — scan your face next.`, 'success', 'Your vault is ready');
      if (location.hash !== '#/scan' && location.hash !== '#/scan') location.hash = '#/scan'; else await handleRoute({ initial: false });
    });
  }

  mount();
}

// ------------------------------------------------------------------ events & start
window.addEventListener('hashchange', () => { handleRoute({ initial: false }); });
document.addEventListener('fv:open-lightbox', (ev) => { const d = ev.detail || {}; openLightbox(d.items || [], d.index || 0); });
window.addEventListener('fv:profile-updated', (ev) => {
  if (ev.detail?.profile) {
    state.profile = ev.detail.profile;
    updateNavCounts();
  }
});
window.addEventListener('fv:index-started', () => {
  state.index = { ...(state.index || {}), running: true, phase: 'starting', percent: 0 };
  renderIndexPill(state.index);
  setTimeout(pollIndex, 80);
});
window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !state.lightbox && !isModalOpen()) setSidebarOpen(false);
});
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => { /* file:// or unsupported */ }); });
}

boot();
