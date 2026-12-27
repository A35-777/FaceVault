// Vault Trash: restore or permanently delete cleanup batches.
import { api } from '../api.js';
import {
  $, $$, esc, icon, refreshIcons, toast, confirmDialog, emptyState, setButtonLoading, fmtBytes, fmtDateTime, timeAgo,
} from '../ui.js';

function batchItemsHTML(batch) {
  const items = batch.items || [];
  return `<div class="trash-items">${items.map((it) => `
    <div class="trash-item" title="${esc(it.filename)}${it.remote_original ? ` · from ${esc(it.remote_original)}` : ''}">
      <span class="trash-thumb">
        ${it.thumb_url ? `<img src="${esc(it.thumb_url)}" alt="" loading="lazy">` : icon('image-off')}
        ${it.remote_original ? `<span class="trash-cloud" title="Cloud file">${icon('cloud')}</span>` : ''}
      </span>
      <span class="trash-name ellipsis">${esc(it.filename)}</span>
    </div>`).join('')}</div>`;
}

function batchHTML(batch) {
  const n = batch.remaining ?? (batch.items || []).length;
  const statusLabel = batch.status === 'partial' ? 'Partly restored' : 'In trash';
  return `<article class="card trash-batch" data-batch="${esc(batch.id)}">
    <header class="trash-batch-head">
      <div class="trash-batch-title">
        <span class="trash-batch-icon">${icon('trash-2')}</span>
        <div>
          <h3>${n} photo${n === 1 ? '' : 's'} <span class="dot-sep">·</span> ${fmtBytes(batch.total_size || 0)}</h3>
          <p class="muted small">Moved ${timeAgo(batch.created_at)} <span class="dot-sep">·</span> ${fmtDateTime(batch.created_at)} <span class="dot-sep">·</span> Batch <span class="mono">${esc(batch.id)}</span></p>
        </div>
      </div>
      <span class="badge ${batch.status === 'partial' ? 'badge-amber' : 'badge-slate'}">${icon(batch.status === 'partial' ? 'triangle-alert' : 'archive')}<span>${statusLabel}</span></span>
    </header>
    ${batchItemsHTML(batch)}
    <footer class="trash-batch-foot">
      <span class="trash-note">${icon('shield-check')} Originals are kept until you delete this batch forever.</span>
      <div class="trash-batch-actions">
        <button type="button" class="btn btn-danger-soft" data-action="purge" data-batch="${esc(batch.id)}" data-count="${n}">${icon('flame')}<span>Delete forever</span></button>
        <button type="button" class="btn btn-primary" data-action="restore" data-batch="${esc(batch.id)}" data-count="${n}">${icon('rotate-ccw')}<span>Restore ${n === 1 ? 'photo' : 'all'}</span></button>
      </div>
    </footer>
  </article>`;
}

export async function loadTrash(pageEl, ctx) {
  await ctx.refreshCore();
  let batches = [];
  let disposed = false;
  let loading = true;

  pageEl.innerHTML = `<div class="trash-page"><div id="trash-content"><div class="page-loading"><span class="spinner spinner-lg"></span><span>Opening Vault Trash…</span></div></div></div>`;
  const content = $('#trash-content', pageEl);

  function render() {
    const totalItems = batches.reduce((a, b) => a + (b.remaining ?? (b.items || []).length), 0);
    const totalBytes = batches.reduce((a, b) => a + (b.total_size || 0), 0);
    if (!batches.length) {
      content.innerHTML = `
        <div class="trash-hero card">
          <div class="trash-hero-art">${icon('trash-2')}</div>
          <span class="eyebrow">Vault Trash</span>
          <h2>Nothing in the trash</h2>
          <p>When you clean up photos without you, they wait here safely — never permanently deleted — until you decide to restore them or empty the trash.</p>
          <div class="trash-hero-actions">
            <a class="btn btn-primary" href="#/cleanup">${icon('sparkles')}<span>Open Clean Up</span></a>
            <a class="btn btn-ghost" href="#/library">${icon('library')}<span>Browse Library</span></a>
          </div>
        </div>`;
      refreshIcons(content);
      return;
    }
    content.innerHTML = `
      <section class="card trash-summary">
        <div class="trash-summary-info">
          <div class="trash-summary-icon">${icon('archive')}</div>
          <div>
            <span class="eyebrow">Recoverable trash</span>
            <h2>${totalItems} photo${totalItems === 1 ? '' : 's'} <span class="dot-sep">·</span> ${fmtBytes(totalBytes)}</h2>
            <p>Restore a batch to put every file back in its original folder. Delete forever only when you're sure.</p>
          </div>
        </div>
        <button type="button" class="btn btn-danger-soft" id="trash-empty" data-count="${totalItems}">${icon('flame')}<span>Empty trash (${totalItems})</span></button>
      </section>
      <div class="trash-list">${batches.map(batchHTML).join('')}</div>
      <p class="trash-footnote">${icon('info')} Vault Trash lives inside FaceVault's private data folder. If you removed files from a synced folder (OneDrive, iCloud, Google Drive), that sync may already have updated your cloud copy.</p>`;
    refreshIcons(content);
  }

  async function refresh() {
    try {
      const data = await api('/api/trash');
      if (disposed) return;
      batches = data.batches || [];
      loading = false;
      render();
    } catch (err) {
      if (disposed) return;
      loading = false;
      content.innerHTML = emptyState({ iconName: 'cloud-off', title: 'Could not load Vault Trash', text: esc(err.message || 'Unknown error'), action: '<button class="btn btn-primary" data-action="reload">' + icon('refresh-cw') + '<span>Try again</span></button>' });
      refreshIcons(content);
    }
  }

  content.addEventListener('click', async (ev) => {
    const reloadBtn = ev.target.closest('[data-action="reload"]');
    if (reloadBtn) { content.innerHTML = `<div class="page-loading"><span class="spinner spinner-lg"></span><span>Opening Vault Trash…</span></div>`; await refresh(); return; }

    const emptyBtn = ev.target.closest('#trash-empty');
    if (emptyBtn) {
      const count = Number(emptyBtn.dataset.count) || 0;
      const ok = await confirmDialog({
        title: 'Permanently delete everything in Vault Trash?', tone: 'danger', iconName: 'flame', confirmLabel: `Delete ${count} photo${count === 1 ? '' : 's'} forever`,
        requireCheck: 'I understand this permanently deletes these photos and cannot be undone.',
        message: `<strong>${count} photo${count === 1 ? '' : 's'}</strong> will be permanently deleted from Vault Trash. They will not go to the Windows Recycle Bin.`,
        details: '<span>' + icon('info') + ' Synced folders were already updated when the photos were moved.</span>',
      });
      if (!ok) return;
      setButtonLoading(emptyBtn, true, 'Emptying trash…');
      try {
        const res = await api('/api/trash/empty', { method: 'POST' });
        if (disposed) return;
        const n = res.purged || 0;
        toast(n ? `${n} photo${n === 1 ? '' : 's'} permanently deleted.` : 'Trash was already empty.', res.failed?.length ? 'warning' : 'success', 'Vault Trash emptied');
        await ctx.refreshAfterMutation();
        if (disposed) return;
        await refresh();
      } catch (err) {
        toast(err.message || 'Could not empty the trash.', 'error');
        setButtonLoading(emptyBtn, false);
      }
      return;
    }

    const restoreBtn = ev.target.closest('[data-action="restore"]');
    if (restoreBtn) {
      const batchId = restoreBtn.dataset.batch;
      const count = Number(restoreBtn.dataset.count) || 0;
      setButtonLoading(restoreBtn, true, 'Restoring…');
      try {
        const res = await api(`/api/trash/${encodeURIComponent(batchId)}/restore`, { method: 'POST' });
        if (disposed) return;
        const n = res.restored || 0;
        if (n) {
          toast(`${n} photo${n === 1 ? ' restored to its original folder' : 's restored to their original folders'}${res.failed?.length ? ` · ${res.failed.length} could not be restored` : ''}.`, res.failed?.length ? 'warning' : 'success', 'Restored');
        } else {
          toast(res.failed?.[0]?.error || 'Nothing could be restored.', 'error');
        }
        await ctx.refreshAfterMutation();
        if (disposed) return;
        await refresh();
        if (!n) setButtonLoading(restoreBtn, false);
      } catch (err) {
        toast(err.message || 'Could not restore this batch.', 'error');
        if (document.body.contains(restoreBtn)) setButtonLoading(restoreBtn, false);
      }
      return;
    }

    const purgeBtn = ev.target.closest('[data-action="purge"]');
    if (purgeBtn) {
      const batchId = purgeBtn.dataset.batch;
      const count = Number(purgeBtn.dataset.count) || 0;
      const ok = await confirmDialog({
        title: `Permanently delete ${count} photo${count === 1 ? '' : 's'}?`, tone: 'danger', iconName: 'flame', confirmLabel: 'Delete forever',
        requireCheck: 'I understand these photos will be permanently deleted and cannot be restored.',
        message: 'This batch will be removed from Vault Trash for good. It does not go to the Windows Recycle Bin.',
        details: `<span>${icon('info')} Restoring is only possible before you delete forever.</span>`,
      });
      if (!ok) return;
      setButtonLoading(purgeBtn, true, 'Deleting…');
      try {
        const res = await api(`/api/trash/${encodeURIComponent(batchId)}/purge`, { method: 'POST' });
        if (disposed) return;
        const n = res.purged || 0;
        toast(n ? `${n} photo${n === 1 ? '' : 's'} permanently deleted.` : 'Nothing was deleted.', res.failed?.length ? 'warning' : 'success', 'Deleted forever');
        await ctx.refreshAfterMutation();
        if (disposed) return;
        await refresh();
      } catch (err) {
        toast(err.message || 'Could not delete this batch.', 'error');
        if (document.body.contains(purgeBtn)) setButtonLoading(purgeBtn, false);
      }
    }
  });

  await refresh();
  ctx.state.pageCleanup = () => { disposed = true; };
}
