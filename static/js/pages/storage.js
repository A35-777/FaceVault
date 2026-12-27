// Storage: connect local folders and already-synced folders (OneDrive, iCloud, Google Drive, Dropbox).
import { api } from '../api.js';
import {
  $, esc, icon, refreshIcons, toast, confirmDialog, setButtonLoading, emptyState, providerInfo, fmtDateTime, timeAgo,
} from '../ui.js';

function sourceCardHTML(src, ctx) {
  const p = providerInfo(src.provider);
  const running = Boolean(ctx.state.index?.running);
  return `<article class="source-card" data-source="${src.id}">
    <span class="source-icon tone-${p.tone}">${icon(p.icon)}</span>
    <div class="source-copy">
      <div class="source-title-row">
        <strong class="ellipsis">${esc(src.name)}</strong>
        <span class="badge badge-slate">${icon(src.provider === 'local' ? 'hard-drive' : 'folder-sync')}<span>${p.label}</span></span>
        ${src.last_scan ? `<span class="source-scanned" title="${esc(fmtDateTime(src.last_scan))}">${icon('clock')}<span>Scanned ${esc(timeAgo(src.last_scan))}</span></span>` : ''}
      </div>
      <span class="source-path mono ellipsis" title="${esc(src.path)}">${esc(src.path)}</span>
      <div class="source-meta">
        <span>${icon('images')}<span><strong>${src.photo_count || 0}</strong> photo${src.photo_count === 1 ? '' : 's'} indexed</span></span>
        ${src.error_count ? `<span class="meta-warn">${icon('triangle-alert')}<span>${src.error_count} unreadable</span></span>` : ''}
        ${src.missing_count ? `<span class="meta-muted">${icon('image-off')}<span>${src.missing_count} moved/trashed</span></span>` : ''}
      </div>
    </div>
    <div class="source-actions">
      <button type="button" class="btn btn-ghost btn-sm" data-action="scan-source" data-id="${src.id}" ${running ? 'disabled' : ''} title="Scan this folder for new photos">${icon(running ? 'loader-circle' : 'scan-search')}<span>Scan</span></button>
      ${ctx.state.info?.local_mode ? `<button type="button" class="btn btn-ghost btn-sm" data-action="open-source" data-path="${esc(src.path)}" title="Open this folder">${icon('folder-open')}<span>Open</span></button>` : ''}
      <button type="button" class="btn btn-ghost btn-sm source-remove" data-action="remove-source" data-id="${src.id}" data-name="${esc(src.name)}" title="Remove from FaceVault">${icon('trash-2')}<span>Remove</span></button>
    </div>
  </article>`;
}

function discoveredCardHTML(d) {
  const p = providerInfo(d.provider);
  return `<article class="discovered-card ${d.already_added ? 'is-added' : ''}">
    <span class="discovered-icon tone-${p.tone}">${icon(p.icon)}</span>
    <div class="discovered-copy">
      <div class="discovered-title"><strong class="ellipsis">${esc(d.label)}${d.provider === 'local' ? ` <span class="muted">· ${esc(d.name)}</span>` : ''}</strong></div>
      <span class="discovered-path mono ellipsis" title="${esc(d.path)}">${esc(d.path)}</span>
      <span class="discovered-meta">${esc(d.reason || p.label)} · ${d.photo_count}${d.truncated ? '+' : ''} photo${d.photo_count === 1 ? '' : 's'}</span>
    </div>
    ${d.already_added
      ? `<span class="badge badge-mint discovered-badge">${icon('check')}<span>Connected</span></span>`
      : `<button type="button" class="btn btn-primary btn-sm" data-action="add-discovered" data-path="${esc(d.path)}" data-name="${esc(d.provider === 'local' ? `${d.label} · ${d.name}` : d.label)}" data-provider="${esc(d.provider)}">${icon('plus')}<span>Add</span></button>`}
  </article>`;
}

export async function loadStorage(pageEl, ctx) {
  const st = { sources: [], discovered: [], local_mode: false, default_export: '', loading: true, refreshing: false, showAll: false, adding: false, error: null };
  let disposed = false;
  const local = Boolean(ctx.state.info?.local_mode);
  st.local_mode = local;

  pageEl.innerHTML = `<div class="storage-page"><div id="storage-content"></div></div>`;
  const content = $('#storage-content', pageEl);

  async function refresh(force = false) {
    if (st.refreshing) return;
    st.refreshing = true;
    try {
      const data = await api(`/api/sources?refresh=${force ? 'true' : 'false'}`);
      if (disposed) return;
      st.sources = data.sources || [];
      st.discovered = data.discovered || [];
      st.default_export = data.default_export || '';
      st.loading = false; st.error = null;
      render();
    } catch (err) {
      if (disposed) return;
      st.loading = false; st.error = err.message || 'Unknown error';
      render();
    } finally { st.refreshing = false; }
  }

  function render() {
    if (st.loading) {
      content.innerHTML = `<div class="storage-skeleton"><div class="skeleton sk-block"></div><div class="skeleton sk-block"></div></div>`;
      return;
    }
    if (st.error) {
      content.innerHTML = emptyState({ iconName: 'cloud-off', title: 'Could not load storage', text: esc(st.error), action: '<button class="btn btn-primary" data-action="refresh">' + icon('refresh-cw') + '<span>Try again</span></button>' });
      refreshIcons(content);
      return;
    }
    const running = Boolean(ctx.state.index?.running);
    const shown = st.showAll ? st.discovered : st.discovered.slice(0, 8);

    content.innerHTML = `
      <section class="card storage-connected">
        <div class="storage-section-head">
          <div class="storage-head-copy">
            <div class="storage-head-icon tone-indigo">${icon('database')}</div>
            <div>
              <span class="eyebrow">Connected</span>
              <h2>Your photo folders <span class="head-count">${st.sources.length}</span></h2>
              <p>Folders FaceVault searches for photos. Originals always stay where they are — FaceVault only keeps thumbnails and face signatures in its own data folder.</p>
            </div>
          </div>
          <div class="storage-head-actions">
            <button type="button" class="btn btn-ghost" data-action="refresh" ${st.refreshing ? 'disabled' : ''}>${icon('refresh-cw', st.refreshing ? 'spin' : '')}<span>Rescan folders</span></button>
            <button type="button" class="btn btn-primary" data-action="scan-all" ${!st.sources.length || running ? 'disabled' : ''}>${icon(running ? 'loader-circle' : 'scan-search', running ? 'spin' : '')}<span>${running ? 'Scanning…' : 'Scan all folders'}</span></button>
          </div>
        </div>
        ${st.sources.length
          ? `<div class="source-list">${st.sources.map((s) => sourceCardHTML(s, ctx)).join('')}</div>`
          : `<div class="storage-empty">${icon('folder-search')}<div><strong>No photo folders connected yet</strong><span>Add a folder from this PC, or a OneDrive, iCloud Drive, Google Drive or Dropbox folder that is already synced to this computer.</span></div></div>`}
      </section>

      <div class="storage-grid storage-grid-local">
        <section class="card storage-panel">
          <div class="storage-panel-head">
            <span class="storage-panel-icon tone-mint">${icon('folder-plus')}</span>
            <div><span class="eyebrow">This PC &amp; synced folders</span><h3>Add a photo folder</h3></div>
          </div>
          <p class="storage-panel-text">Point FaceVault at any folder on this computer${local ? '' : ' (server paths)'}. Synced OneDrive, iCloud Drive, Google Drive and Dropbox folders work exactly like local folders — no cloud login or upload needed.</p>
          <label class="field">
            <span class="field-label">Folder path</span>
            <div class="input-row">
              <input class="input" id="storage-path" placeholder="${local ? 'e.g. C:\\Users\\You\\Pictures or OneDrive\\Photos' : 'e.g. /data/photos'}" autocomplete="off" spellcheck="false">
              ${local ? `<button type="button" class="btn btn-ghost" data-action="browse-add">${icon('folder-open')}<span>Browse…</span></button>` : ''}
            </div>
          </label>
          <label class="field">
            <span class="field-label">Display name <span class="optional">optional</span></span>
            <input class="input" id="storage-name" placeholder="e.g. Family photos, OneDrive camera roll" maxlength="60" autocomplete="off">
          </label>
          <div class="storage-panel-actions">
            <button type="button" class="btn btn-primary" data-action="add-path" ${st.adding ? 'disabled' : ''}>${icon('plus')}<span>${st.adding ? 'Adding…' : 'Add folder & scan'}</span></button>
            <span class="muted small">Indexing starts automatically after adding.</span>
          </div>
        </section>

        <section class="card storage-panel storage-tip-panel">
          <div class="storage-panel-head">
            <span class="storage-panel-icon tone-violet">${icon('folder-sync')}</span>
            <div><span class="eyebrow">Already synced?</span><h3>Use your existing folders</h3></div>
          </div>
          <p class="storage-panel-text">If OneDrive, iCloud Drive, Google Drive or Dropbox is already syncing photos to this PC, just add that folder. FaceVault reads it locally — nothing is uploaded anywhere.</p>
          <ul class="storage-tip-list">
            <li>${icon('cloud')}<span><strong>OneDrive</strong> — usually <span class="mono">C:\\Users\\You\\OneDrive\\Pictures</span></span></li>
            <li>${icon('cloud-sun')}<span><strong>iCloud Drive</strong> — usually <span class="mono">C:\\Users\\You\\iCloudDrive</span> or <span class="mono">iCloud Photos</span></span></li>
            <li>${icon('triangle')}<span><strong>Google Drive</strong> — usually <span class="mono">G:\\My Drive</span> or your synced folder</span></li>
            <li>${icon('box')}<span><strong>Dropbox</strong> — usually <span class="mono">C:\\Users\\You\\Dropbox</span></span></li>
          </ul>
          <p class="muted small">${icon('shield-check')} FaceVault never asks for cloud passwords and never uploads your photos.</p>
        </section>
      </div>

      <section class="card storage-discovered">
        <div class="storage-section-head">
          <div class="storage-head-copy">
            <div class="storage-head-icon tone-sky">${icon('sparkles')}</div>
            <div>
              <span class="eyebrow">Detected on this PC</span>
              <h2>Photo folders we spotted</h2>
              <p>${local ? 'Synced OneDrive, iCloud, Google Drive and Dropbox folders, plus Pictures and Downloads. Photo counts are estimates from file names.' : 'Folders detected on the server. You can also type any path manually above.'}</p>
            </div>
          </div>
          <button type="button" class="btn btn-ghost" data-action="refresh" ${st.refreshing ? 'disabled' : ''}>${icon('refresh-cw', st.refreshing ? 'spin' : '')}<span>${st.refreshing ? 'Scanning…' : 'Look again'}</span></button>
        </div>
        ${st.discovered.length
          ? `<div class="discovered-grid">${shown.map(discoveredCardHTML).join('')}</div>
             ${st.discovered.length > 8 ? `<div class="discovered-more"><button type="button" class="btn btn-ghost btn-sm" data-action="toggle-all">${icon(st.showAll ? 'chevron-up' : 'chevron-down')}<span>${st.showAll ? 'Show fewer' : `Show all ${st.discovered.length} locations`}</span></button></div>` : ''}`
          : `<div class="storage-empty">${icon('folder-search')}<div><strong>No familiar photo folders found</strong><span>${local ? 'That’s okay — use “Browse…” above to pick any folder on this PC, or add a folder like Pictures or OneDrive if you have one.' : 'Type the folder path above to add one.'}</span></div></div>`}
        ${st.default_export ? `<p class="muted small storage-export-hint">${icon('folder-sync')} Gathered “My Photos” exports go to <span class="mono">${esc(st.default_export)}</span> — that folder is never indexed automatically.</p>` : ''}
      </section>`;
    refreshIcons(content);
  }

  async function addLocal(path, name, provider = 'local') {
    if (st.adding) return false;
    const clean = (path || '').trim();
    if (!clean) { toast('Enter or browse for a folder first.', 'warning'); return false; }
    st.adding = true;
    const addBtn = content.querySelector('[data-action="add-path"]');
    if (addBtn) setButtonLoading(addBtn, true, 'Adding…');
    try {
      const src = await api('/api/sources', { method: 'POST', body: { kind: 'local', path: clean, name: name || undefined, provider: provider || 'local' } });
      if (disposed) return false;
      toast(`“${src.name}” added. Indexing its photos in the background.`, 'success', 'Photo folder connected');
      await ctx.refreshCore().catch(() => {});
      if (disposed) return false;
      await refresh(false);
      if (disposed) return false;
      try { await ctx.startIndex({ sourceIds: [src.id] }); } catch (err) { if (err.status !== 409) console.warn(err); }
      return true;
    } catch (err) {
      toast(err.message || 'Could not add that folder.', 'error');
      return false;
    } finally {
      st.adding = false;
      const btn = content.querySelector('[data-action="add-path"]');
      if (btn && document.body.contains(btn)) setButtonLoading(btn, false);
    }
  }

  content.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'refresh') {
      if (st.refreshing) return;
      st.refreshing = true;
      setButtonLoading(btn, true, 'Looking…');
      await refresh(true);
      st.refreshing = false;
      return;
    }
    if (action === 'toggle-all') { st.showAll = !st.showAll; render(); return; }
    if (action === 'scan-all') {
      setButtonLoading(btn, true, 'Starting scan…');
      try { await ctx.startIndex(); toast('Scanning all connected folders in the background.', 'info', 'Scan started'); await ctx.rerenderCurrentPage(true); }
      catch (err) { toast(err.message, 'error'); if (document.body.contains(btn)) setButtonLoading(btn, false); }
      return;
    }
    if (action === 'scan-source') {
      const id = Number(btn.dataset.id);
      setButtonLoading(btn, true, 'Scanning…');
      try { await ctx.startIndex({ sourceIds: [id] }); toast('Scanning this folder in the background.', 'info', 'Scan started'); await ctx.rerenderCurrentPage(true); }
      catch (err) { toast(err.message, 'error'); if (document.body.contains(btn)) setButtonLoading(btn, false); }
      return;
    }
    if (action === 'open-source') { ctx.openFolder(btn.dataset.path); return; }
    if (action === 'remove-source') {
      const id = Number(btn.dataset.id);
      const name = btn.dataset.name || 'this folder';
      const ok = await confirmDialog({
        title: `Disconnect “${name}”?`, tone: 'danger', iconName: 'unlink', confirmLabel: 'Disconnect folder',
        message: 'FaceVault will forget its index of these photos — thumbnails and face signatures for this folder are removed. <strong>Your original photo files are never touched.</strong>',
        details: `<span>${icon('info')} You can add the folder again anytime; it will simply need to be indexed again.</span>`,
      });
      if (!ok) return;
      setButtonLoading(btn, true, 'Removing…');
      try {
        const res = await api(`/api/sources/${id}`, { method: 'DELETE' });
        if (disposed) return;
        toast(res.note || 'Folder disconnected. Original files were not touched.', 'success', 'Disconnected');
        await ctx.refreshCore().catch(() => {});
        if (disposed) return;
        await refresh(false);
      } catch (err) {
        toast(err.message || 'Could not remove this folder.', 'error');
        if (document.body.contains(btn)) setButtonLoading(btn, false);
      }
      return;
    }
    if (action === 'browse-add') {
      const chosen = await ctx.pickFolder('Choose a folder with photos');
      if (!chosen) return;
      const pathInput = $('#storage-path', content);
      const nameInput = $('#storage-name', content);
      if (pathInput) pathInput.value = chosen;
      await addLocal(chosen, nameInput?.value || undefined, 'local');
      return;
    }
    if (action === 'add-path') {
      const path = $('#storage-path', content)?.value || '';
      const name = $('#storage-name', content)?.value || '';
      await addLocal(path, name, 'local');
      return;
    }
    if (action === 'add-discovered') {
      setButtonLoading(btn, true, 'Adding…');
      await addLocal(btn.dataset.path, btn.dataset.name, btn.dataset.provider || 'local');
      return;
    }
  });

  content.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && ev.target.id === 'storage-path') {
      ev.preventDefault();
      const path = $('#storage-path', content)?.value || '';
      addLocal(path, $('#storage-name', content)?.value || '', 'local');
    }
  });

  window.addEventListener('fv:index-started', () => { if (!disposed) refresh(false); });
  await refresh(false);
  ctx.state.pageCleanup = () => { disposed = true; };
}
