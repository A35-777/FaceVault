// My Photos & Library browsers — multi-person aware.
import { api, qs } from '../api.js';
import {
  $, $$, esc, icon, refreshIcons, toast, photoCard, emptyState, skeletonGrid, confirmDialog, setButtonLoading, debounce,
  personAvatar, personInitial,
} from '../ui.js';
import { openExportModal } from '../export-modal.js';

const LIB_TABS = ['all', 'with_me', 'possible', 'without_me', 'no_face', 'without_faces', 'blurry'];
const MY_TABS = ['with_me', 'possible'];
const SORTS = [
  { id: 'newest', label: 'Newest first' },
  { id: 'oldest', label: 'Oldest first' },
  { id: 'confidence', label: 'Best match first' },
  { id: 'name', label: 'File name (A–Z)' },
];

function ownerId(ctx) { return ctx.state.profile?.owner_id || 'p_owner'; }
function peopleList(ctx) { return ctx.state.profile?.people || []; }

function viewPersonFor(store, ctx) {
  const people = peopleList(ctx);
  if (store.person_id === 'any') return { id: 'any', name: 'Anyone I know', is_any: true, is_owner: false, enrolled: people.some((p) => p.enrolled) };
  if (store.person_id) {
    const p = people.find((x) => x.id === store.person_id);
    return p || { id: store.person_id, name: 'Person', is_owner: false, enrolled: false };
  }
  const owner = people.find((p) => p.is_owner) || { id: ownerId(ctx), name: ctx.state.profile?.name || 'you', is_owner: true, enrolled: Boolean(ctx.state.profile?.enrolled) };
  return owner;
}

function whoLabel(view) {
  if (view.is_any) return 'anyone';
  return view.is_owner ? 'you' : view.name;
}

function tabsFor(mode, view) {
  const who = whoLabel(view);
  if (mode === 'my') {
    return [
      { id: 'with_me', label: view.is_any ? 'With anyone' : `With ${who}` },
      { id: 'possible', label: view.is_any ? 'Maybe anyone' : `Maybe ${who}` },
    ];
  }
  return [
    { id: 'all', label: 'All photos' },
    { id: 'with_me', label: view.is_any ? 'With anyone' : `With ${who}` },
    { id: 'possible', label: view.is_any ? 'Maybe anyone' : `Maybe ${who}` },
    { id: 'without_me', label: view.is_any ? 'No one matched' : `Not ${who}` },
    { id: 'no_face', label: 'No face' },
    { id: 'without_faces', label: view.is_any ? 'No one at all' : `Not ${who} at all` },
    { id: 'blurry', label: 'Blurry' },
  ];
}

function personChipsHTML(store, ctx) {
  const people = peopleList(ctx);
  const owner = people.find((p) => p.is_owner);
  const ordered = owner ? [owner, ...people.filter((p) => !p.is_owner)] : people;
  const activeId = store.person_id || ownerId(ctx);
  return `<div class="person-filter-bar" role="group" aria-label="Choose a person">
    <span class="person-filter-label">${icon('users')}<span>Show photos of</span></span>
    <div class="person-chips">
      <button type="button" class="person-chip ${store.person_id === 'any' ? 'active' : ''}" data-person="any" title="Photos with anyone you've enrolled">
        <span class="person-avatar person-avatar-initial person-avatar-any">${icon('users')}</span>
        <span class="person-chip-copy"><strong>Everyone</strong><span>any enrolled person</span></span>
      </button>
      ${ordered.map((p) => `<button type="button" class="person-chip ${activeId === p.id ? 'active' : ''}" data-person="${esc(p.id)}" title="${esc(p.name)}${p.enrolled ? '' : ' — not scanned yet'}">
        ${personAvatar(p)}
        <span class="person-chip-copy"><strong>${esc(p.name)}${p.is_owner ? ' <em>you</em>' : ''}</strong><span>${p.enrolled ? `${p.photo_count || 0} photo${p.photo_count === 1 ? '' : 's'}` : 'Scan needed'}</span></span>
        ${p.enrolled ? '' : `<span class="person-chip-warn">${icon('scan-face')}</span>`}
      </button>`).join('')}
      <a class="person-chip person-chip-add" href="#/scan?add=1" title="Add another person">
        <span class="person-avatar person-avatar-initial person-avatar-add">${icon('plus')}</span>
        <span class="person-chip-copy"><strong>Add person</strong><span>scan a new face</span></span>
      </a>
    </div>
  </div>`;
}

function toolbarHTML(store, ctx, mode) {
  const view = viewPersonFor(store, ctx);
  const tabs = tabsFor(mode, view);
  const sources = ctx.state.dashboard?.sources || [];
  const counts = store.data?.counts || {};
  const cluster = mode === 'lib' ? store.cluster : null;
  const people = peopleList(ctx);
  const owner = people.find((p) => p.is_owner);
  const ordered = owner ? [owner, ...people.filter((p) => !p.is_owner)] : people;
  const personValue = store.person_id || ownerId(ctx);
  return `
    ${mode === 'my' ? personChipsHTML(store, ctx) : ''}
    <div class="browser-tabs" role="tablist" aria-label="Filter photos">
      ${tabs.map((t) => {
        const n = counts[t.id];
        return `<button type="button" role="tab" class="browser-tab ${store.filter === t.id ? 'active' : ''}" data-filter="${t.id}" aria-selected="${store.filter === t.id}">
          <span>${t.label}</span>${n !== undefined ? `<span class="tab-count">${n}</span>` : ''}
        </button>`;
      }).join('')}
    </div>
    <div class="browser-controls">
      <label class="search-box">
        <span class="search-icon">${icon('search')}</span>
        <input type="search" id="browser-search" placeholder="Search by file name…" value="${esc(store.q)}" autocomplete="off" aria-label="Search photos by file name">
      </label>
      <div class="browser-selects">
        ${mode === 'lib' ? `<label class="select-wrap" title="Classify photos by person">
          <span class="select-icon">${icon('users')}</span>
          <select id="browser-person" aria-label="Classify photos by person">
            ${ordered.map((p) => `<option value="${esc(p.id)}" ${personValue === p.id ? 'selected' : ''}>${esc(p.name)}${p.is_owner ? ' (you)' : ''}${p.enrolled ? '' : ' — scan needed'}</option>`).join('')}
            <option value="any" ${personValue === 'any' ? 'selected' : ''}>Anyone I know</option>
          </select>
        </label>` : ''}
        <label class="select-wrap" title="Filter by source">
          <span class="select-icon">${icon('database')}</span>
          <select id="browser-source" aria-label="Filter by photo source">
            <option value="">All sources</option>
            ${sources.map((s) => `<option value="${s.id}" ${String(store.source_id) === String(s.id) ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
          </select>
        </label>
        <label class="select-wrap" title="Sort photos">
          <span class="select-icon">${icon('arrow-down-wide-narrow')}</span>
          <select id="browser-sort" aria-label="Sort photos">
            ${SORTS.map((s) => `<option value="${s.id}" ${store.sort === s.id ? 'selected' : ''}>${s.label}</option>`).join('')}
          </select>
        </label>
        <button type="button" class="btn btn-ghost btn-sm select-toggle ${store.selecting ? 'is-active' : ''}" id="browser-select-toggle" aria-pressed="${store.selecting}">
          ${icon(store.selecting ? 'x' : 'check-square')}<span>${store.selecting ? 'Cancel select' : 'Select'}</span>
        </button>
      </div>
    </div>
    ${cluster ? `<div class="cluster-chip-row"><span class="cluster-chip">${icon('user-round')}<span>Showing photos with <strong>${esc(cluster.name || 'this person')}</strong></span><button type="button" class="cluster-chip-x" data-clear-cluster aria-label="Clear person filter">${icon('x')}</button></span></div>` : ''}
    ${!view.enrolled ? `<div class="notice notice-indigo">${icon('scan-face')}<span>${view.is_any ? 'Scan at least one person and every photo they are in will be collected here.' : `${esc(view.is_owner ? 'You have' : `${view.name} has`)} no face samples yet. Scan ${view.is_owner ? 'your face' : `${esc(view.name)}'s face`} once and matching starts automatically.`} <a href="#/scan${view.is_any ? '' : `?person=${encodeURIComponent(view.id)}`}" class="link-inline">${icon('scan-face')} Scan now ${icon('arrow-right')}</a></span></div>` : ''}
    ${mode === 'my' && view.enrolled && store.filter === 'possible' ? `<div class="notice notice-amber">${icon('circle-help')}<span>These photos are somewhat similar to ${view.is_any ? 'someone you know' : `${esc(whoLabel(view))}'s face signature`} but below the strong-match threshold. Review them, or try a more lenient sensitivity in Settings.</span></div>` : ''}
  `;
}

function bulkBarHTML(store) {
  if (!store.selecting) return '';
  const n = store.selected.size;
  return `
    <div class="bulk-bar card ${n ? 'has-selection' : ''}" id="bulk-bar">
      <div class="bulk-info">
        <span class="bulk-count">${n}</span>
        <span class="bulk-label">${n === 1 ? 'photo selected' : 'photos selected'}</span>
        <button type="button" class="btn btn-ghost btn-sm" id="bulk-select-page">Select all on page</button>
        ${n ? `<button type="button" class="btn btn-ghost btn-sm" id="bulk-clear">Clear</button>` : ''}
      </div>
      <div class="bulk-actions">
        <button type="button" class="btn btn-ghost btn-sm" id="bulk-export" ${n ? '' : 'disabled'}>${icon('folder-sync')}<span>Gather selected</span></button>
        <button type="button" class="btn btn-danger-soft btn-sm" id="bulk-trash" ${n ? '' : 'disabled'}>${icon('trash-2')}<span>Move to Vault Trash</span></button>
      </div>
    </div>`;
}

function infoLine(data, store, mode, ctx) {
  if (!data) return '';
  const total = data.total || 0;
  if (!total) return '';
  const view = viewPersonFor(store, ctx);
  const start = (data.page - 1) * data.page_size + 1;
  const end = Math.min(total, start + (data.items?.length || 0) - 1);
  const c = data.counts || {};
  const bits = [];
  if (data.view_enrolled) {
    const who = whoLabel(view);
    bits.push(`${c.with_me || 0} with ${who}`, `${c.possible || 0} maybe ${who}`, `${(c.without_me || 0) + (c.no_face || 0)} without ${who}`);
  }
  if (c.blurry) bits.push(`${c.blurry} blurry`);
  return `<div class="browser-info">
    <span>Showing <strong>${start}–${end}</strong> of <strong>${total}</strong> photo${total === 1 ? '' : 's'}${bits.length ? ` · ${bits.join(' · ')}` : ''}</span>
    ${store.loading ? '<span class="mini-loading"><span class="spinner spinner-xs"></span>Updating…</span>' : ''}
  </div>`;
}

function pagerHTML(data) {
  if (!data || (data.pages || 1) <= 1) return '';
  const page = data.page || 1;
  const pages = data.pages || 1;
  const nums = [];
  const push = (n) => { if (!nums.includes(n)) nums.push(n); };
  push(1);
  for (let n = Math.max(2, page - 1); n <= Math.min(pages - 1, page + 1); n += 1) push(n);
  push(pages);
  nums.sort((a, b) => a - b);
  const parts = [];
  let prev = 0;
  for (const n of nums) {
    if (prev && n - prev > 1) parts.push('<span class="pager-gap">…</span>');
    parts.push(`<button type="button" class="pager-num ${n === page ? 'active' : ''}" data-page="${n}" ${n === page ? 'aria-current="page"' : ''}>${n}</button>`);
    prev = n;
  }
  return `<nav class="pager" aria-label="Photo pages">
    <button type="button" class="pager-btn" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''} aria-label="Previous page">${icon('chevron-left')}</button>
    ${parts.join('')}
    <button type="button" class="pager-btn" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''} aria-label="Next page">${icon('chevron-right')}</button>
  </nav>`;
}

function gridHTML(store, mode, ctx) {
  const data = store.data;
  const view = viewPersonFor(store, ctx);
  if (!data) return skeletonGrid(12);
  if (!data.items?.length) {
    if (store.q || store.source_id || (mode === 'lib' && store.cluster)) {
      return emptyState({ iconName: 'search-x', title: 'No photos match those filters', text: 'Try clearing the search or choosing a different source or person.', action: '<button class="btn btn-ghost" data-clear-filters>Clear filters</button>' });
    }
    if (!data.view_enrolled) {
      const who = view.is_any ? 'your first person' : (view.is_owner ? 'your face' : `${view.name}'s face`);
      return emptyState({
        iconName: 'scan-face', title: `Scan ${who} to find photos`,
        text: 'One clear photo is all it takes. If the photo has several people, you can pick the right face. Matching runs on this device — nothing is uploaded.',
        action: `<a class="btn btn-primary" href="#/scan${view.is_any ? '' : `?person=${encodeURIComponent(view.id)}`}">${icon('scan-face')}<span>Scan ${view.is_any ? 'a face' : esc(view.is_owner ? 'my face' : view.name)}</span></a>`,
      });
    }
    if ((data.counts?.all || 0) === 0) {
      return emptyState({ iconName: 'folder-search', title: 'No photos indexed yet', text: 'Connect your photos and run a scan. Matches will appear here automatically.', action: '<a class="btn btn-primary" href="#/storage">' + icon('plus') + '<span>Add photos</span></a>' });
    }
    if (store.filter === 'possible') {
      return emptyState({ iconName: 'circle-check', title: 'No uncertain matches', text: `Nothing landed in the “Maybe ${whoLabel(view)}” zone. Every clear match is in the strong matches tab.`, action: '<button class="btn btn-ghost" data-filter="with_me">' + icon('user-check') + '<span>View strong matches</span></button>' });
    }
    if (store.filter === 'with_me') {
      return emptyState({ iconName: 'search-x', title: `No strong matches for ${whoLabel(view)} yet`, text: 'None of the indexed photos crossed the strong-match threshold. Check the “Maybe” tab, add another angle, or try a more lenient sensitivity.', action: '<button class="btn btn-ghost" data-filter="possible">' + icon('circle-help') + '<span>Review maybe matches</span></button> <a class="btn btn-ghost" href="#/scan' + (view.is_any ? '' : `?person=${encodeURIComponent(view.id)}`) + '">Add a sample</a>' });
    }
    return emptyState({ iconName: 'circle-check', title: 'Nothing in this group', text: 'No photos fall into this category right now.', action: '<button class="btn btn-ghost" data-filter="all">View all photos</button>' });
  }
  return `<div class="photo-grid ${store.selecting ? 'selecting' : ''}">${data.items.map((p) => photoCard(p, { selectable: store.selecting, selected: store.selected.has(p.id), viewPerson: view })).join('')}</div>`;
}

async function mountBrowser(pageEl, ctx, mode) {
  const store = mode === 'lib' ? ctx.state.lib : ctx.state.my;
  const cluster = mode === 'lib' ? store.cluster : null;
  const people = peopleList(ctx);
  if (store.person_id && store.person_id !== 'any' && !people.some((p) => p.id === store.person_id)) store.person_id = '';

  pageEl.innerHTML = `
    <div class="browser-page">
      <section class="card browser-toolbar" id="browser-toolbar"></section>
      <div id="bulk-slot"></div>
      <div id="browser-info-slot"></div>
      <div id="browser-grid" class="browser-grid" aria-live="polite"></div>
      <div id="browser-pager-slot"></div>
    </div>`;

  const toolbarEl = $('#browser-toolbar', pageEl);
  const bulkSlot = $('#bulk-slot', pageEl);
  const infoSlot = $('#browser-info-slot', pageEl);
  const gridEl = $('#browser-grid', pageEl);
  const pagerSlot = $('#browser-pager-slot', pageEl);

  let disposed = false;
  let loadSeq = 0;

  function drawChrome() {
    toolbarEl.innerHTML = toolbarHTML(store, ctx, mode);
    refreshIcons(toolbarEl);
    bulkSlot.innerHTML = bulkBarHTML(store);
    refreshIcons(bulkSlot);
    infoSlot.innerHTML = infoLine(store.data, store, mode, ctx);
    pagerSlot.innerHTML = pagerHTML(store.data);
    refreshIcons(pagerSlot);
  }

  function drawGrid() {
    gridEl.innerHTML = gridHTML(store, mode, ctx);
    refreshIcons(gridEl);
    gridEl.classList.toggle('is-loading', Boolean(store.loading));
  }

  function updateBulkBar() {
    bulkSlot.innerHTML = bulkBarHTML(store);
    refreshIcons(bulkSlot);
  }

  async function load({ scroll = false, soft = false } = {}) {
    const seq = ++loadSeq;
    store.loading = true;
    if (!store.data) {
      gridEl.innerHTML = skeletonGrid(12);
    } else if (soft) {
      infoSlot.innerHTML = infoLine(store.data, store, mode, ctx);
      refreshIcons(infoSlot);
    } else {
      gridEl.classList.add('is-loading');
    }
    const params = {
      filter: store.filter, sort: store.sort, page: store.page, page_size: store.pageSize,
      source_id: store.source_id || undefined, q: store.q || undefined,
      cluster_id: cluster?.id || undefined,
      person_id: store.person_id || undefined,
    };
    try {
      const data = await api(`/api/photos${qs(params)}`);
      if (disposed || seq !== loadSeq) return;
      store.data = data;
      const ids = new Set((data.items || []).map((p) => p.id));
      for (const id of Array.from(store.selected)) if (!ids.has(id)) store.selected.delete(id);
      store.loading = false;
      drawChrome();
      drawGrid();
      if (scroll) {
        const top = pageEl.getBoundingClientRect().top + window.scrollY - 90;
        window.scrollTo({ top, behavior: 'smooth' });
      }
    } catch (err) {
      if (disposed || seq !== loadSeq) return;
      store.loading = false;
      if (err?.status === 401) return;
      console.error('photos load failed', err);
      gridEl.classList.remove('is-loading');
      gridEl.innerHTML = emptyState({ iconName: 'cloud-off', title: 'Could not load your photos', text: esc(err.message || 'Unknown error'), action: '<button class="btn btn-primary" data-retry>' + icon('refresh-cw') + '<span>Try again</span></button>' });
      refreshIcons(gridEl);
    }
  }

  function syncUrl() {
    const owner = ownerId(ctx);
    const personParam = store.person_id && store.person_id !== owner ? store.person_id : '';
    if (mode === 'lib') {
      ctx.syncHash('library', {
        filter: store.filter !== 'all' ? store.filter : '', cluster: cluster?.id || '',
        name: cluster?.name || '', person: personParam,
      });
    } else {
      ctx.syncHash('my-photos', { filter: store.filter === 'possible' ? 'possible' : '', person: personParam });
    }
  }

  function setFilter(filter) {
    const allowed = mode === 'my' ? MY_TABS : LIB_TABS;
    if (!allowed.includes(filter)) filter = mode === 'my' ? 'with_me' : 'all';
    if (store.filter === filter) return;
    store.filter = filter; store.page = 1; store.selected = new Set();
    syncUrl();
    if (store.data) drawChrome();
    load();
  }

  function setPerson(id) {
    const owner = ownerId(ctx);
    store.person_id = id === owner ? '' : id;
    store.page = 1; store.selected = new Set();
    syncUrl();
    load();
  }

  const debouncedSearch = debounce((value) => {
    store.q = value; store.page = 1;
    load({ soft: true });
  }, 320);

  // ------------------------------------------------------------------ events
  toolbarEl.addEventListener('click', (ev) => {
    const personBtn = ev.target.closest('[data-person]');
    if (personBtn) { setPerson(personBtn.dataset.person); return; }
    const tab = ev.target.closest('[data-filter]');
    if (tab) { setFilter(tab.dataset.filter); return; }
    if (ev.target.closest('[data-clear-cluster]')) {
      store.cluster = null; store.page = 1; store.selected = new Set();
      ctx.syncHash('library', { filter: store.filter !== 'all' ? store.filter : '', person: store.person_id || '' });
      ctx.rerenderCurrentPage(true);
      return;
    }
    if (ev.target.closest('#browser-select-toggle')) {
      store.selecting = !store.selecting; store.selected = new Set();
      drawChrome(); drawGrid();
      return;
    }
  });
  toolbarEl.addEventListener('input', (ev) => {
    if (ev.target.id === 'browser-search') debouncedSearch(ev.target.value.trim());
  });
  toolbarEl.addEventListener('change', (ev) => {
    if (ev.target.id === 'browser-person') { setPerson(ev.target.value); return; }
    if (ev.target.id === 'browser-source') { store.source_id = ev.target.value; store.page = 1; load(); }
    if (ev.target.id === 'browser-sort') { store.sort = ev.target.value; store.page = 1; load(); }
  });

  bulkSlot.addEventListener('click', async (ev) => {
    if (ev.target.closest('#bulk-clear')) { store.selected = new Set(); updateBulkBar(); drawGrid(); return; }
    if (ev.target.closest('#bulk-select-page')) {
      const items = store.data?.items || [];
      const allSelected = items.length > 0 && items.every((p) => store.selected.has(p.id));
      if (allSelected) items.forEach((p) => store.selected.delete(p.id));
      else items.forEach((p) => store.selected.add(p.id));
      updateBulkBar(); drawGrid();
      return;
    }
    const exportBtn = ev.target.closest('#bulk-export');
    if (exportBtn) {
      const ids = Array.from(store.selected);
      if (!ids.length) return;
      openExportModal(ctx, { photoIds: ids, onDone: async () => { store.selected = new Set(); await load({ soft: true }); } });
      return;
    }
    const trashBtn = ev.target.closest('#bulk-trash');
    if (trashBtn) {
      const ids = Array.from(store.selected);
      if (!ids.length) return;
      const ok = await confirmDialog({
        title: `Move ${ids.length} photo${ids.length === 1 ? '' : 's'} to Vault Trash?`, tone: 'danger', iconName: 'trash-2',
        confirmLabel: `Move ${ids.length} to Trash`, requireCheck: 'I understand these photos leave their current folders and can be restored from Vault Trash.',
        message: 'Nothing is permanently deleted. Files are moved into FaceVault\'s recoverable Vault Trash until you choose to empty it.',
        details: `<span>${icon('info')} For synced folders (OneDrive, iCloud, Google Drive), removing a file also removes it from the synced cloud folder.</span>`,
      });
      if (!ok) return;
      setButtonLoading(trashBtn, true, 'Moving…');
      try {
        const res = await api('/api/cleanup/execute', { method: 'POST', body: { options: { photo_ids: ids }, expected_count: ids.length } });
        const moved = res.moved || 0;
        if (moved) {
          toast(`${moved} photo${moved === 1 ? '' : 's'} moved to Vault Trash. Restore anytime from there.`, res.failed?.length ? 'warning' : 'success', 'Moved to Vault Trash');
          store.selected = new Set(); store.selecting = false;
          await ctx.refreshAfterMutation();
          await load();
        } else {
          toast(res.failed?.[0]?.error || 'Nothing was moved.', 'error');
          setButtonLoading(trashBtn, false);
        }
      } catch (err) {
        toast(err.message || 'Could not move those photos.', 'error');
        setButtonLoading(trashBtn, false);
      }
    }
  });

  gridEl.addEventListener('click', (ev) => {
    const retry = ev.target.closest('[data-retry]');
    if (retry) { load(); return; }
    const clear = ev.target.closest('[data-clear-filters]');
    if (clear) {
      store.q = ''; store.source_id = ''; store.page = 1;
      if (mode === 'lib' && store.cluster) { store.cluster = null; ctx.syncHash('library', { filter: store.filter !== 'all' ? store.filter : '', person: store.person_id || '' }); }
      load();
      return;
    }
    const filterBtn = ev.target.closest('[data-filter]');
    if (filterBtn) { setFilter(filterBtn.dataset.filter); return; }
    const card = ev.target.closest('.photo-card');
    if (!card) return;
    const id = card.dataset.photoId;
    const items = store.data?.items || [];
    if (store.selecting) {
      if (store.selected.has(id)) store.selected.delete(id); else store.selected.add(id);
      card.classList.toggle('is-selected', store.selected.has(id));
      const mark = card.querySelector('.select-mark');
      if (mark) mark.innerHTML = store.selected.has(id) ? `<i data-lucide="check"></i>` : '';
      refreshIcons(card);
      updateBulkBar();
      return;
    }
    const idx = items.findIndex((p) => p.id === id);
    if (idx >= 0) document.dispatchEvent(new CustomEvent('fv:open-lightbox', { detail: { items, index: idx } }));
  });

  pagerSlot.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-page]');
    if (!btn || btn.disabled) return;
    const page = Number(btn.dataset.page);
    if (!Number.isFinite(page) || page < 1 || page === store.page) return;
    store.page = page; store.selected = new Set();
    load({ scroll: true });
  });

  function onPhotosChanged() { if (!disposed) load({ soft: true }); }
  function onIndexTick(s) {
    if (disposed) return;
    const pill = $('#browser-info-slot .mini-loading');
    if (store.data && (s.running || s.phase === 'done')) {
      infoSlot.innerHTML = infoLine(store.data, store, mode, ctx) + (s.running
        ? `<span class="index-inline"><span class="spinner spinner-xs"></span>Indexing ${s.processed || 0}/${s.total || '…'} · ${Math.round(s.percent || 0)}%</span>` : '');
    }
    if (pill) refreshIcons(pill);
  }
  window.addEventListener('fv:photos-changed', onPhotosChanged);
  if (mode === 'lib') ctx.state.indexTick = onIndexTick;

  drawChrome();
  drawGrid();
  await load();

  return () => {
    disposed = true;
    window.removeEventListener('fv:photos-changed', onPhotosChanged);
    if (mode === 'lib' && ctx.state.indexTick === onIndexTick) ctx.state.indexTick = null;
  };
}

export async function loadMyPhotos(pageEl, ctx) {
  await ctx.refreshCore();
  const cleanup = await mountBrowser(pageEl, ctx, 'my');
  ctx.state.pageCleanup = cleanup;
}

export async function loadLibrary(pageEl, ctx) {
  await ctx.refreshCore();
  const cleanup = await mountBrowser(pageEl, ctx, 'lib');
  ctx.state.pageCleanup = cleanup;
}
