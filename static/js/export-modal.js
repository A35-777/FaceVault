// Quick export dialog used from Library/My Photos bulk actions.
import { api } from './api.js';
import {
  $, esc, icon, refreshIcons, toast, openModal, confirmDialog, setButtonLoading, fmtBytes,
} from './ui.js';

/**
 * Ask where to gather the selected photos, then run the export.
 * @param {object} ctx app context
 * @param {{ photoIds?: string[], includePossible?: boolean, onDone?: Function }} opts
 */
export function openExportModal(ctx, { photoIds = null, includePossible = false, onDone = null } = {}) {
  const info = ctx.state.info || {};
  const dash = ctx.state.dashboard || {};
  const local = Boolean(info.local_mode);
  const defaultDest = dash.export_dir || info.export_dir || '';
  let mode = 'copy';
  let busy = false;

  const body = `
    <div class="export-form">
      <div class="export-intro">
        <div class="export-intro-icon">${icon('folder-sync')}</div>
        <div>
          <strong>Gather these photos into one tidy folder</strong>
          <p>Copies are sorted into <span class="mono">Year / Year-Month</span> folders, with duplicate names handled automatically.</p>
        </div>
      </div>
      <label class="field">
        <span class="field-label">Destination folder${local ? '' : ' (on the server)'}</span>
        <div class="input-row">
          <input class="input" id="ex-dest" value="${esc(defaultDest)}" placeholder="Folder to gather photos into" autocomplete="off">
          ${local ? `<button type="button" class="btn btn-ghost" id="ex-browse">${icon('folder-open')}<span>Browse</span></button>` : ''}
        </div>
        <span class="field-hint">Keep the default to use FaceVault's own “My Photos” folder — it won't be re-indexed.</span>
      </label>
      <div class="field">
        <span class="field-label">What should happen to the originals?</span>
        <div class="segmented" id="ex-mode" role="group" aria-label="Export mode">
          <button type="button" data-mode="copy" class="active">${icon('copy')}<span>Keep originals (copy)</span></button>
          <button type="button" data-mode="move">${icon('move-right')}<span>Move out of source folders</span></button>
        </div>
        <span class="field-hint" id="ex-mode-hint">Safest option. Your original folders stay exactly as they are, and you get a gathered copy of every photo with you.</span>
      </div>
      ${includePossible ? `<div class="notice notice-amber">${icon('circle-help')}<span>This also includes photos flagged as <strong>Maybe you</strong>.</span></div>` : ''}
    </div>`;
  const footer = `
    <button type="button" class="btn btn-ghost" data-modal-close>Cancel</button>
    <button type="button" class="btn btn-primary" id="ex-run">${icon('sparkles')}<span>Gather my photos</span></button>`;

  openModal({
    title: 'Gather & export photos', subtitle: photoIds ? `${photoIds.length} selected photo${photoIds.length === 1 ? '' : 's'}` : null,
    iconName: 'folder-sync', size: 'md', body, footer,
    onMount: ({ card, close }) => {
      const destInput = $('#ex-dest', card);
      const modeEl = $('#ex-mode', card);
      const hint = $('#ex-mode-hint', card);
      modeEl?.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-mode]');
        if (!btn) return;
        mode = btn.dataset.mode;
        modeEl.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('active', b === btn));
        hint.textContent = mode === 'move'
          ? (local ? 'Photos are copied into the gathered folder, then removed from their original folders.' : 'Photos are copied into the gathered folder, then removed from local source folders on the server.')
          : 'Safest option. Your original folders stay exactly as they are, and you get a gathered copy of every photo with you.';
      });
      $('#ex-browse', card)?.addEventListener('click', async () => {
        const chosen = await ctx.pickFolder('Choose a folder for your gathered photos');
        if (chosen) destInput.value = chosen;
      });
      const runBtn = $('#ex-run', card);
      runBtn.addEventListener('click', async () => {
        if (busy) return;
        const destination = destInput.value.trim();
        if (!destination) { destInput.focus(); toast('Choose a destination folder first.', 'warning'); return; }
        if (mode === 'move') {
          const ok = await confirmDialog({
            title: 'Move originals into the gathered folder?', tone: 'danger', iconName: 'move-right',
            confirmLabel: 'Gather & move originals',
            message: 'Photos will be copied into the new folder and then removed from their original source folders. Local photos can be re-indexed from the new folder later.',
            details: `<span>${icon('info')} The gathered copies stay in <span class="mono">${esc(destination)}</span>.</span>`,
          });
          if (!ok) return;
        }
        busy = true;
        setButtonLoading(runBtn, true, 'Gathering…');
        try {
          const options = { destination, mode };
          if (photoIds) options.photo_ids = photoIds;
          if (includePossible) options.include_possible = true;
          const res = await api('/api/export/execute', { method: 'POST', body: { options } });
          close(undefined);
          await ctx.refreshAfterMutation();
          const lines = [];
          if (res.exported) lines.push(`${res.exported} photo${res.exported === 1 ? '' : 's'} gathered into ${res.destination}`);
          if (res.moved) lines.push(`${res.moved} original${res.moved === 1 ? '' : 's'} moved`);
          if (res.failed?.length) lines.push(`${res.failed.length} failed: ${res.failed[0].error}`);
          if (res.exported) {
            toast(lines.join(' · '), res.failed?.length ? 'warning' : 'success', 'Photos gathered');
            showExportResult(ctx, res);
          } else {
            toast(lines[0] || 'Nothing was exported.', 'error', 'Export did not finish');
          }
          onDone?.(res);
        } catch (err) {
          toast(err.message || 'Export failed.', 'error', 'Could not gather photos');
          setButtonLoading(runBtn, false);
        } finally {
          busy = false;
        }
      });
      setTimeout(() => { try { destInput.focus(); destInput.setSelectionRange(destInput.value.length, destInput.value.length); } catch { /* noop */ } }, 80);
      refreshIcons(card);
    },
  });
}

export function showExportResult(ctx, res) {
  const info = ctx.state.info || {};
  const local = Boolean(info.local_mode);
  const openBody = [
    res.destination ? `<div class="result-path"><span class="result-path-label">${icon('folder')} Gathered folder</span><span class="mono ellipsis" title="${esc(res.destination)}">${esc(res.destination)}</span></div>` : '',
    res.failed?.length ? `<div class="notice notice-red">${icon('circle-alert')}<span>${res.failed.length} photo${res.failed.length === 1 ? '' : 's'} could not be gathered: ${esc(res.failed[0].error)}</span></div>` : '',
    `<p class="muted small">${res.moved ? 'Originals that were moved are no longer in their source folders. ' : ''}The gathered folder is left out of indexing, so your copies won't be scanned twice.</p>`,
  ].join('');
  const footer = `
    <button type="button" class="btn btn-ghost" data-modal-close>Done</button>
    ${local && res.destination ? `<button type="button" class="btn btn-primary" id="exr-open">${icon('folder-open')}<span>Open folder</span></button>` : ''}`;
  openModal({
    title: 'Your photos are gathered', subtitle: `${res.exported} photo${res.exported === 1 ? '' : 's'} sorted into Year / Month folders`,
    iconName: 'party-popper', tone: 'mint', size: 'md', body: openBody, footer,
    onMount: ({ card }) => {
      $('#exr-open', card)?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        setButtonLoading(btn, true, 'Opening…');
        try { await api('/api/system/open', { method: 'POST', body: { path: res.destination } }); setButtonLoading(btn, false); }
        catch (err) { toast(err.message, 'warning'); setButtonLoading(btn, false); }
      });
    },
  });
}

export function sizeLine(bytes) {
  return fmtBytes(bytes);
}
