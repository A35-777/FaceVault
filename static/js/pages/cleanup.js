// Clean Up Studio: gather photos with your people and safely clear the rest.
import { api } from '../api.js';
import {
  $, $$, esc, icon, refreshIcons, toast, confirmDialog, setButtonLoading, fmtBytes, classInfo, personAvatar,
} from '../ui.js';
import { showExportResult } from '../export-modal.js';

function cleanupOptions(opt) {
  const o = {
    person_ids: opt.person_ids,
    include_without_me: Boolean(opt.include_without_me),
    include_no_face: Boolean(opt.include_no_face),
    include_possible: Boolean(opt.include_possible),
    include_blurry: Boolean(opt.include_blurry),
  };
  if (opt.source_id) o.source_ids = [Number(opt.source_id)];
  return o;
}

function exportOptions(opt) {
  return {
    person_ids: opt.person_ids,
    destination: opt.destination, mode: opt.mode, include_possible: Boolean(opt.include_possible_export),
  };
}

function sampleStrip(items) {
  return `<div class="preview-strip">${items.map((p) => {
    const c = classInfo(p.classification);
    return `<div class="preview-thumb" title="${esc(p.filename)} · ${c.label}">
      <img src="${esc(p.thumb_url)}" alt="" loading="lazy"><span class="preview-thumb-tag badge-${c.tone}">${c.label}</span>
    </div>`;
  }).join('')}</div>`;
}

export async function loadCleanup(pageEl, ctx) {
  await ctx.refreshCore();
  const allPeople = ctx.state.profile?.people || [];
  const enrolledPeople = allPeople.filter((p) => p.enrolled);
  const owner = allPeople.find((p) => p.is_owner);
  const local = Boolean(ctx.state.info?.local_mode);
  const sources = ctx.state.dashboard?.sources || [];

  if (!enrolledPeople.length) {
    pageEl.innerHTML = `<div class="card cleanup-locked">
      <div class="cleanup-locked-art">${icon('scan-face')}</div>
      <span class="eyebrow">One quick step first</span>
      <h2>Scan at least one person to unlock Clean Up</h2>
      <p>FaceVault needs a private face signature before it can tell which photos to keep. Add yourself, family or friends — it takes about five seconds per person and stays entirely on this device.</p>
      <div class="cleanup-locked-actions">
        <a class="btn btn-gradient btn-lg" href="#/scan">${icon('scan-face')}<span>Scan a face</span>${icon('arrow-right')}</a>
        <a class="btn btn-ghost btn-lg" href="#/storage">${icon('cloud')}<span>Manage photo sources</span></a>
      </div>
      <div class="cleanup-locked-steps">
        <span>${icon('check')} Scan your people</span><span>${icon('check')} Index your photos</span><span>${icon('check')} Gather &amp; clear safely</span>
      </div>
    </div>`;
    refreshIcons(pageEl);
    return;
  }

  const defaultIds = owner && owner.enrolled ? [owner.id] : [enrolledPeople[0].id];
  const state = {
    opt: {
      person_ids: defaultIds,
      include_without_me: true, include_no_face: false, include_possible: false, include_blurry: false,
      include_possible_export: false, source_id: '',
      destination: ctx.state.dashboard?.export_dir || ctx.state.info?.export_dir || '',
      mode: 'copy',
    },
    selection: { counts: null, loading: true },
    duplicates: { loading: true, data: null, error: null },
    expPreview: null, expSig: '',
    cleanPreview: null, cleanSig: '',
    cleanResult: null,
    busy: '',
  };
  let disposed = false;

  const selectedPeople = () => enrolledPeople.filter((p) => state.opt.person_ids.includes(p.id));
  const personLabel = (p) => (p.is_owner ? 'you' : p.name);
  const peopleNames = () => {
    const names = selectedPeople().map(personLabel);
    return names.length ? names.join(' + ') : 'your people';
  };
  const counts = () => state.selection.counts || { total: 0, with_me: 0, possible: 0, without_me: 0, no_face: 0 };

  async function loadSelection() {
    state.selection.loading = true;
    try {
      const res = await api(`/api/people/selection-summary?person_ids=${encodeURIComponent(state.opt.person_ids.join(','))}`);
      if (disposed) return;
      state.selection.counts = res;
    } catch (err) {
      if (disposed) return;
      toast(err.message || 'Could not count photos for those people.', 'error');
    } finally {
      state.selection.loading = false;
    }
  }

  async function loadDuplicates() {
    state.duplicates.loading = true;
    try {
      const res = await api('/api/duplicates?threshold=8');
      if (disposed) return;
      state.duplicates.data = res; state.duplicates.error = null;
    } catch (err) {
      if (disposed) return;
      state.duplicates.error = err.message || 'Could not check for duplicates.';
    } finally {
      state.duplicates.loading = false;
    }
  }

  pageEl.innerHTML = `
    <div class="cleanup-page">
      <section class="cleanup-intro card">
        <div class="cleanup-intro-copy">
          <span class="eyebrow">Clean Up Studio</span>
          <h2>Keep the photos of your people. <em>Clear the rest.</em></h2>
          <p>Choose who you want to keep, gather every photo with them into one tidy folder, then move the leftovers out of your library. Nothing is ever deleted automatically — everything goes to Vault Trash where you can restore it.</p>
        </div>
        <div class="cleanup-steps">
          <div class="cleanup-step"><span class="step-num">1</span><div><strong>Gather your people</strong><span>Copies of every photo with them, sorted by year &amp; month.</span></div></div>
          <div class="step-arrow">${icon('arrow-right')}</div>
          <div class="cleanup-step"><span class="step-num">2</span><div><strong>Clear the rest</strong><span>Photos without them go to a restorable Vault Trash.</span></div></div>
        </div>
      </section>

      <section class="card cleanup-people-card" id="cleanup-people"></section>

      <div class="cleanup-grid">
        <section class="card studio-card" id="export-studio"></section>
        <section class="card studio-card studio-danger" id="cleanup-studio"></section>
      </div>

      <section class="card duplicates-card" id="duplicates-card"></section>

      <section class="safety-grid">
        <div class="safety-item">${icon('shield-check')}<div><strong>Review before anything moves</strong><span>You always see an exact preview and count first. If your library changes in between, FaceVault stops and asks you to review again.</span></div></div>
        <div class="safety-item">${icon('rotate-ccw')}<div><strong>Vault Trash, not permanent delete</strong><span>Cleared photos are kept in FaceVault's trash with their original location recorded, so one click puts them back.</span></div></div>
        <div class="safety-item">${icon('hard-drive')}<div><strong>Works with local &amp; synced folders</strong><span>OneDrive, iCloud Drive, Google Drive and Dropbox folders synced to this PC work exactly like local folders. No cloud account or upload is needed.</span></div></div>
      </section>
    </div>`;

  const peopleEl = $('#cleanup-people', pageEl);
  const exportEl = $('#export-studio', pageEl);
  const cleanEl = $('#cleanup-studio', pageEl);
  const duplicatesEl = $('#duplicates-card', pageEl);

  function invalidation() {
    const es = JSON.stringify(exportOptions(state.opt));
    if (state.expSig && state.expSig !== es) { state.expPreview = null; state.expSig = ''; }
    const cs = JSON.stringify(cleanupOptions(state.opt));
    if (state.cleanSig && state.cleanSig !== cs) { state.cleanPreview = null; state.cleanSig = ''; }
  }

  // ------------------------------------------------------------------ people picker
  function renderPeople() {
    const selected = new Set(state.opt.person_ids);
    peopleEl.innerHTML = `
      <div class="cleanup-people-head">
        <div class="cleanup-people-copy">
          <span class="eyebrow">Who are you keeping?</span>
          <h3>Keep photos with <em>${esc(peopleNames())}</em></h3>
          <p>Pick one or more people. Clean Up keeps photos with any of them and clears the rest. A photo with several people is kept if even one selected person is in it.</p>
        </div>
        <div class="cleanup-people-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-people="all">${icon('users')}<span>Everyone</span></button>
          ${owner && owner.enrolled ? `<button type="button" class="btn btn-ghost btn-sm" data-people="owner">${icon('user-round')}<span>Only me</span></button>` : ''}
        </div>
      </div>
      <div class="cleanup-people-chips">
        ${enrolledPeople.map((p) => `<button type="button" class="cleanup-person-chip ${selected.has(p.id) ? 'active' : ''}" data-clean-person="${esc(p.id)}" aria-pressed="${selected.has(p.id)}">
          ${personAvatar(p)}
          <span class="cleanup-person-copy"><strong>${esc(p.name)}${p.is_owner ? ' <em>you</em>' : ''}</strong><span>${p.photo_count || 0} photo${p.photo_count === 1 ? '' : 's'}</span></span>
          <span class="cleanup-person-check">${selected.has(p.id) ? icon('check') : icon('plus')}</span>
        </button>`).join('')}
        <a class="cleanup-person-chip cleanup-person-add" href="#/scan?add=1">${icon('user-plus')}<span>Add person</span></a>
      </div>`;
    refreshIcons(peopleEl);
  }

  // ------------------------------------------------------------------ export panel
  function renderExport() {
    const c = counts();
    const o = state.opt;
    exportEl.innerHTML = `
      <header class="studio-head">
        <div class="studio-head-icon tone-indigo">${icon('folder-sync')}</div>
        <div class="studio-head-copy">
          <span class="eyebrow">Step 1 · Gather</span>
          <h3>Collect every photo with ${esc(peopleNames())}</h3>
          <p>FaceVault copies your photos into a clean <span class="mono">Year / Year-Month</span> folder so you have them all in one place.</p>
        </div>
      </header>
      <div class="studio-body">
        <div class="flow-row">
          <div class="flow-pill tone-mint">${icon('user-check')}<div><strong>${c.with_me}</strong><span>strong match${c.with_me === 1 ? '' : 'es'} with ${esc(peopleNames())}</span></div></div>
          <div class="flow-op">+</div>
          <label class="flow-pill flow-toggle ${o.include_possible_export ? 'is-on' : ''}">
            <input type="checkbox" data-opt="include_possible_export" ${o.include_possible_export ? 'checked' : ''}>
            <div><strong>${c.possible}</strong><span>maybe <em>include?</em></span></div>
            <span class="flow-check">${icon('check')}</span>
          </label>
        </div>

        <label class="field">
          <span class="field-label">Destination folder${local ? '' : ' on the server'}</span>
          <div class="input-row">
            <input class="input" data-opt="destination" value="${esc(o.destination)}" placeholder="Folder for your gathered photos" autocomplete="off" spellcheck="false">
            ${local ? `<button type="button" class="btn btn-ghost" data-action="browse-dest">${icon('folder-open')}<span>Browse</span></button>` : ''}
          </div>
          <span class="field-hint">The default “My Photos” folder is never re-indexed. To keep the library clean, choose a destination outside your photo sources.</span>
        </label>

        <div class="field">
          <span class="field-label">What happens to the originals?</span>
          <div class="segmented" data-seg="mode" role="group" aria-label="Export mode">
            <button type="button" data-mode="copy" class="${o.mode === 'copy' ? 'active' : ''}">${icon('copy')}<span>Keep originals <em>(copy)</em></span></button>
            <button type="button" data-mode="move" class="${o.mode === 'move' ? 'active' : ''}">${icon('move-right')}<span>Move out of sources</span></button>
          </div>
          <span class="field-hint">${o.mode === 'copy'
            ? 'Your original folders stay untouched. You simply get a gathered copy of every photo with your people.'
            : 'Photos are gathered into the new folder and then removed from their original folders.'}</span>
        </div>

        <div id="export-preview-slot">${exportPreviewHTML()}</div>
      </div>`;
    refreshIcons(exportEl);
  }

  function exportPreviewHTML() {
    const p = state.expPreview;
    const c = counts();
    const base = c.with_me + (state.opt.include_possible_export ? c.possible : 0);
    if (!p) {
      return `<div class="studio-action-row">
        <button type="button" class="btn btn-primary btn-lg" data-action="preview-export" ${base === 0 ? 'disabled' : ''}>${icon('eye')}<span>Preview what will be gathered</span></button>
        <span class="studio-action-note">${base === 0 ? 'No photos matched yet — add a face sample, then run a library scan.' : `Nothing is copied until you confirm the preview.`}</span>
      </div>`;
    }
    const years = Object.entries(p.by_year || {}).sort((a, b) => b[0].localeCompare(a[0]));
    return `<div class="preview-box">
      <div class="preview-head">
        <div>
          <span class="eyebrow">Export preview</span>
          <h4>${p.total} photo${p.total === 1 ? '' : 's'} ready to gather <span class="dot-sep">·</span> ${fmtBytes(p.total_size)}</h4>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="preview-export">${icon('refresh-cw')}<span>Refresh preview</span></button>
      </div>
      <div class="preview-chips">
        ${years.map(([y, n]) => `<span class="chip">${icon('calendar')}<span>${esc(y)}</span><strong>${n}</strong></span>`).join('')}
        <span class="chip">${icon('folder')}<span class="ellipsis" title="${esc(p.destination)}">${esc(p.destination)}</span></span>
      </div>
      ${p.items?.length ? sampleStrip(p.items.slice(0, 12)) : ''}
      <div class="preview-actions">
        <button type="button" class="btn btn-primary btn-lg" data-action="execute-export" ${state.busy === 'export' ? 'disabled' : ''}>${icon('sparkles')}<span>Gather ${p.total} photo${p.total === 1 ? '' : 's'}${state.opt.mode === 'move' ? ' & move originals' : ''}</span></button>
        <span class="preview-safety">${icon('lock')} ${state.opt.mode === 'move' ? 'Originals move only after you confirm.' : 'Original photos are never changed or deleted.'}</span>
      </div>
    </div>`;
  }

  // ------------------------------------------------------------------ cleanup panel
  function selectedCleanupCount() {
    const c = counts();
    let n = 0;
    if (state.opt.include_without_me) n += c.without_me;
    if (state.opt.include_no_face) n += c.no_face;
    if (state.opt.include_possible) n += c.possible;
    if (state.opt.include_blurry) n += c.blurry || 0;
    return n;
  }

  function renderCleanup() {
    const c = counts();
    const o = state.opt;
    const n = selectedCleanupCount();
    cleanEl.innerHTML = `
      <header class="studio-head">
        <div class="studio-head-icon tone-coral">${icon('sparkles')}</div>
        <div class="studio-head-copy">
          <span class="eyebrow">Step 2 · Clear</span>
          <h3>Clear out the photos without ${esc(peopleNames())}</h3>
          <p>Choose what to tidy up. The safe default only selects photos where other faces were found and none of them are your selected people.</p>
        </div>
      </header>
      <div class="studio-body">
        <div id="cleanup-result-slot">${cleanupResultHTML()}</div>

        <div class="field">
          <span class="field-label">Which photos should be cleared?</span>
          <div class="choice-list">
            <label class="choice-row ${o.include_without_me ? 'is-on' : ''} tone-slate">
              <input type="checkbox" data-opt="include_without_me" ${o.include_without_me ? 'checked' : ''}>
              <span class="choice-icon">${icon('user-x')}</span>
              <span class="choice-copy"><strong>Photos with other people — none of ${esc(peopleNames())}</strong><span>Faces were found, but none match the selected people.</span></span>
              <span class="choice-count">${c.without_me}</span>
              <span class="choice-check">${icon('check')}</span>
            </label>
            <label class="choice-row ${o.include_no_face ? 'is-on' : ''} tone-slate">
              <input type="checkbox" data-opt="include_no_face" ${o.include_no_face ? 'checked' : ''}>
              <span class="choice-icon">${icon('image-off')}</span>
              <span class="choice-copy"><strong>Photos with no faces at all</strong><span>Screenshots, landscapes, receipts, scenery — no person detected.</span></span>
              <span class="choice-count">${c.no_face}</span>
              <span class="choice-check">${icon('check')}</span>
            </label>
            <label class="choice-row choice-warn ${o.include_possible ? 'is-on' : ''} tone-amber">
              <input type="checkbox" data-opt="include_possible" ${o.include_possible ? 'checked' : ''}>
              <span class="choice-icon">${icon('circle-help')}</span>
              <span class="choice-copy"><strong>Photos flagged “Maybe” <em class="choice-tag">Review first</em></strong><span>Similar to one of your selected people but below the strong-match threshold. These might be blurry or side-angle photos of them.</span></span>
              <span class="choice-count">${c.possible}</span>
              <span class="choice-check">${icon('check')}</span>
            </label>
            <label class="choice-row choice-warn ${o.include_blurry ? 'is-on' : ''} tone-amber">
              <input type="checkbox" data-opt="include_blurry" ${o.include_blurry ? 'checked' : ''}>
              <span class="choice-icon">${icon('focus')}</span>
              <span class="choice-copy"><strong>Blurry or out-of-focus photos <em class="choice-tag">Review first</em></strong><span>Low sharpness scores. May include intentionally soft portraits or night shots.</span></span>
              <span class="choice-count">${c.blurry || 0}</span>
              <span class="choice-check">${icon('check')}</span>
            </label>
          </div>
          ${o.include_possible ? `<div class="notice notice-amber">${icon('triangle-alert')}<span><strong>Heads up:</strong> “Maybe” photos can include your selected people. Review them in <a class="link-inline" href="#/library?filter=possible">Library → Maybe</a> before clearing, or leave this group unchecked and sort them by hand.</span></div>` : ''}
        </div>

        ${sources.length > 1 ? `<label class="field">
          <span class="field-label">Limit to one source <span class="optional">optional</span></span>
          <div class="select-wrap select-wrap-block">
            <span class="select-icon">${icon('database')}</span>
            <select data-opt="source_id" aria-label="Limit cleanup to one source">
              <option value="">All connected sources</option>
              ${sources.map((s) => `<option value="${s.id}" ${String(o.source_id) === String(s.id) ? 'selected' : ''}>${esc(s.name)} · ${s.photo_count || 0} photos</option>`).join('')}
            </select>
          </div>
        </label>` : ''}

        <div id="cleanup-preview-slot">${cleanupPreviewHTML(n)}</div>
      </div>`;
    refreshIcons(cleanEl);
  }

  function cleanupResultHTML() {
    const r = state.cleanResult;
    if (!r) return '';
    const moved = r.moved || 0;
    const failed = r.failed || [];
    return `<div class="result-banner ${failed.length ? 'has-warn' : ''}">
      <div class="result-banner-icon">${icon(failed.length ? 'triangle-alert' : 'circle-check')}</div>
      <div class="result-banner-copy">
        <strong>${moved ? `${moved} photo${moved === 1 ? '' : 's'} moved to Vault Trash${r.moved_size ? ` · ${fmtBytes(r.moved_size)}` : ''}` : 'No photos were moved'}</strong>
        <span>${failed.length ? `${failed.length} could not be moved: ${esc(failed[0].error)}. ` : ''}${moved ? 'They stay safely in Vault Trash until you restore them or empty the trash.' : ''}</span>
      </div>
      <div class="result-banner-actions">
        ${moved && r.batch?.id ? `<button type="button" class="btn btn-ghost btn-sm" data-action="undo-cleanup" data-batch="${esc(r.batch.id)}">${icon('rotate-ccw')}<span>Undo — restore them</span></button>` : ''}
        <a class="btn btn-ghost btn-sm" href="#/trash">${icon('trash-2')}<span>Open Vault Trash</span></a>
        <button type="button" class="icon-btn icon-btn-sm" data-action="dismiss-result" aria-label="Dismiss">${icon('x')}</button>
      </div>
    </div>`;
  }

  function cleanupPreviewHTML(n) {
    const p = state.cleanPreview;
    const o = state.opt;
    if (!p) {
      return `<div class="studio-action-row">
        <button type="button" class="btn btn-danger btn-lg" data-action="preview-cleanup" ${n === 0 || state.busy === 'preview-cleanup' ? 'disabled' : ''}>${icon('eye')}<span>Preview photos to clear${n ? ` (${n})` : ''}</span></button>
        <span class="studio-action-note">${n === 0 ? 'Nothing in the selected groups right now.' : 'You will see every candidate before anything moves.'}</span>
      </div>`;
    }
    const byClass = p.counts || {};
    const labels = { without_me: 'Not them', no_face: 'No face', possible: 'Maybe', with_me: 'With them' };
    const tones = { without_me: 'slate', no_face: 'slate', possible: 'amber', with_me: 'mint' };
    return `<div class="preview-box preview-danger">
      <div class="preview-head">
        <div>
          <span class="eyebrow">Cleanup preview</span>
          <h4>${p.total} photo${p.total === 1 ? '' : 's'} without ${esc(peopleNames())} <span class="dot-sep">·</span> ${fmtBytes(p.total_size)}</h4>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="preview-cleanup">${icon('refresh-cw')}<span>Refresh preview</span></button>
      </div>
      <div class="preview-chips">
        ${Object.entries(byClass).map(([k, v]) => `<span class="chip"><span class="badge badge-${tones[k] || 'slate'}">${icon(k === 'no_face' ? 'image-off' : (k === 'possible' ? 'circle-help' : 'user-x'))}<span>${labels[k] || k}</span></span><strong>${v}</strong></span>`).join('')}
        ${p.blurry_count ? `<span class="chip chip-amber">${icon('focus')}<span>${p.blurry_count} blurry photo${p.blurry_count === 1 ? '' : 's'} included</span></span>` : ''}
        <span class="chip">${icon('rotate-ccw')}<span>Restorable from Vault Trash</span></span>
      </div>
      ${p.items?.length ? sampleStrip(p.items) : ''}
      ${p.items?.length < p.total ? `<p class="muted small preview-more">Showing the ${p.items.length} most recent of ${p.total} photos. All ${p.total} will be moved.</p>` : ''}
      <div class="preview-actions">
        <button type="button" class="btn btn-danger btn-lg" data-action="execute-cleanup" ${state.busy === 'cleanup' ? 'disabled' : ''}>${icon('trash-2')}<span>Move ${p.total} photo${p.total === 1 ? '' : 's'} to Vault Trash</span></button>
        <span class="preview-safety">${icon('shield-check')} You'll confirm once more. Nothing is permanently deleted.</span>
      </div>
      ${o.include_possible ? `<p class="preview-warning">${icon('triangle-alert')} This batch includes photos flagged “Maybe”. They might be of your selected people — restore individual files from Vault Trash if needed.</p>` : ''}
    </div>`;
  }

  function updateExportPreviewSlot() {
    const slot = $('#export-preview-slot', exportEl);
    if (slot) { slot.innerHTML = exportPreviewHTML(); refreshIcons(slot); }
  }
  function updateCleanupPreviewSlot() {
    const slot = $('#cleanup-preview-slot', cleanEl);
    if (!slot) return;
    slot.innerHTML = cleanupPreviewHTML(selectedCleanupCount());
    refreshIcons(slot);
  }
  function updateCleanupResultSlot() {
    const slot = $('#cleanup-result-slot', cleanEl);
    if (slot) { slot.innerHTML = cleanupResultHTML(); refreshIcons(slot); }
  }
  function renderDuplicates() {
    const d = state.duplicates;
    if (d.loading) {
      duplicatesEl.innerHTML = `<div class="duplicates-head"><div><span class="eyebrow">Smart cleanup</span><h3>Near-duplicates &amp; burst shots</h3></div><span class="mini-loading"><span class="spinner spinner-xs"></span>Checking perceptual hashes…</span></div>`;
      return;
    }
    if (d.error) {
      duplicatesEl.innerHTML = `<div class="duplicates-head"><div><span class="eyebrow">Smart cleanup</span><h3>Near-duplicates &amp; burst shots</h3></div><button type="button" class="btn btn-ghost btn-sm" data-action="refresh-duplicates">${icon('refresh-cw')}<span>Try again</span></button></div><p class="muted small">${esc(d.error)}</p>`;
      refreshIcons(duplicatesEl);
      return;
    }
    const data = d.data || { groups: [], total_duplicates: 0, total_groups: 0 };
    const groups = data.groups || [];
    const allIds = groups.flatMap((g) => g.items.filter((i) => !i.is_best).map((i) => i.id));
    duplicatesEl.innerHTML = `
      <div class="duplicates-head">
        <div class="duplicates-head-copy">
          <span class="eyebrow">Smart cleanup</span>
          <h3>Near-duplicates &amp; burst shots</h3>
          <p>FaceVault compares perceptual hashes to find copies and burst shots. The sharpest, highest-quality copy is marked <strong>Keep</strong>; the rest can go to Vault Trash.</p>
        </div>
        <div class="duplicates-head-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-duplicates">${icon('refresh-cw')}<span>Refresh</span></button>
          ${allIds.length ? `<button type="button" class="btn btn-danger-soft btn-sm" data-action="trash-all-duplicates" data-ids="${esc(allIds.join(','))}">${icon('trash-2')}<span>Move ${allIds.length} duplicate${allIds.length === 1 ? '' : 's'} to Vault Trash</span></button>` : ''}
        </div>
      </div>
      ${groups.length ? `<div class="duplicates-list">${groups.slice(0, 8).map((g) => {
        const rest = g.items.filter((i) => !i.is_best);
        const ids = rest.map((i) => i.id).join(',');
        return `<div class="duplicate-group">
          <div class="duplicate-best">
            <span class="duplicate-keep">${icon('star')}<span>Keep</span></span>
            <img src="${esc(g.best.thumb_url)}" alt="" loading="lazy">
            <div class="duplicate-best-copy"><strong class="ellipsis" title="${esc(g.best.filename)}">${esc(g.best.filename)}</strong><span>${g.best.width || '?'}×${g.best.height || '?'} · quality ${Math.round(g.best.quality_score || 0)}</span></div>
          </div>
          <div class="duplicate-rest">
            ${rest.slice(0, 5).map((i) => `<div class="duplicate-item" title="${esc(i.filename)}"><img src="${esc(i.thumb_url)}" alt="" loading="lazy"><span class="ellipsis">${esc(i.filename)}</span></div>`).join('')}
            ${rest.length > 5 ? `<span class="duplicate-more">+${rest.length - 5}</span>` : ''}
          </div>
          <button type="button" class="btn btn-ghost btn-sm duplicate-trash-btn" data-action="trash-group" data-ids="${esc(ids)}">${icon('trash-2')}<span>Keep best, trash ${rest.length}</span></button>
        </div>`;
      }).join('')}</div>
      ${data.total_groups > 8 ? `<p class="muted small duplicates-more">Showing 8 of ${data.total_groups} groups · ${data.total_duplicates} extra copies found.</p>` : ''}`
      : `<div class="duplicates-empty">${icon('copy-check')}<div><strong>No near-duplicates found</strong><span>Every indexed photo looks visually distinct. New scans update this automatically.</span></div></div>`}`;
    refreshIcons(duplicatesEl);
  }

  async function trashDuplicates(ids, btn) {
    if (!ids.length) return;
    const ok = await confirmDialog({
      title: `Move ${ids.length} duplicate${ids.length === 1 ? '' : 's'} to Vault Trash?`, tone: 'danger', iconName: 'trash-2',
      confirmLabel: `Move ${ids.length} to Vault Trash`,
      requireCheck: 'I understand these photos leave their folders and can be restored from Vault Trash.',
      message: 'The best copy of each group stays in your library. The extra copies move to Vault Trash until you restore or empty it.',
    });
    if (!ok) return;
    setButtonLoading(btn, true, 'Moving…');
    try {
      const res = await api('/api/cleanup/execute', { method: 'POST', body: { options: { photo_ids: ids }, expected_count: ids.length } });
      if (disposed) return;
      if (res.moved) {
        toast(`${res.moved} duplicate${res.moved === 1 ? '' : 's'} moved to Vault Trash.`, res.failed?.length ? 'warning' : 'success', 'Duplicates cleared');
        await ctx.refreshAfterMutation();
        await loadSelection();
        await loadDuplicates();
        if (disposed) return;
        renderAll();
      } else {
        toast(res.failed?.[0]?.error || 'Nothing was moved.', 'error');
        setButtonLoading(btn, false);
      }
    } catch (err) {
      toast(err.message || 'Could not move those duplicates.', 'error');
      if (document.body.contains(btn)) setButtonLoading(btn, false);
    }
  }

  function renderAll() {
    renderPeople();
    renderExport();
    renderCleanup();
    renderDuplicates();
  }

  // ------------------------------------------------------------------ actions
  async function doPreviewExport(btn) {
    invalidation();
    setButtonLoading(btn, true, 'Preparing preview…');
    try {
      const p = await api('/api/export/preview', { method: 'POST', body: { options: exportOptions(state.opt) } });
      if (disposed) return;
      state.expPreview = p; state.expSig = JSON.stringify(exportOptions(state.opt));
      updateExportPreviewSlot();
    } catch (err) {
      toast(err.message || 'Could not build the preview.', 'error');
      setButtonLoading(btn, false);
    }
  }

  async function doExecuteExport(btn) {
    const p = state.expPreview;
    if (!p || !p.total) return;
    const o = state.opt;
    if (o.mode === 'move') {
      const ok = await confirmDialog({
        title: 'Gather & move the originals?', tone: 'danger', iconName: 'move-right', confirmLabel: `Gather ${p.total} & move originals`,
        message: `Copies of ${p.total} photo${p.total === 1 ? '' : 's'} will be placed in the gathered folder, then originals will be removed from their source folders.`,
        details: `<span>${icon('folder')} Destination: <span class="mono">${esc(o.destination)}</span></span>`,
      });
      if (!ok) return;
    }
    state.busy = 'export';
    setButtonLoading(btn, true, 'Gathering photos…');
    try {
      const options = exportOptions(o);
      const res = await api('/api/export/execute', { method: 'POST', body: { options } });
      state.busy = '';
      if (disposed) return;
      if (res.exported) {
        await ctx.refreshAfterMutation();
        await loadSelection();
        state.expPreview = null; state.expSig = '';
        state.cleanPreview = null; state.cleanSig = '';
        if (disposed) return;
        renderAll();
        showExportResult(ctx, res);
      } else {
        toast(res.failed?.[0]?.error || 'Nothing was exported.', 'error', 'Export did not finish');
        updateExportPreviewSlot();
      }
    } catch (err) {
      state.busy = '';
      if (disposed) return;
      toast(err.message || 'Export failed.', 'error');
      updateExportPreviewSlot();
    }
  }

  async function doPreviewCleanup(btn) {
    invalidation();
    setButtonLoading(btn, true, 'Checking photos…');
    try {
      const p = await api('/api/cleanup/preview', { method: 'POST', body: { options: cleanupOptions(state.opt) } });
      if (disposed) return;
      state.cleanPreview = p; state.cleanSig = JSON.stringify(cleanupOptions(state.opt));
      updateCleanupPreviewSlot();
    } catch (err) {
      toast(err.message || 'Could not build the cleanup preview.', 'error');
      setButtonLoading(btn, false);
    }
  }

  async function doExecuteCleanup(btn) {
    const p = state.cleanPreview;
    if (!p || !p.total) return;
    const ok = await confirmDialog({
      title: `Move ${p.total} photo${p.total === 1 ? '' : 's'} to Vault Trash?`, tone: 'danger', iconName: 'trash-2',
      confirmLabel: `Move ${p.total} to Vault Trash`,
      requireCheck: 'I understand these photos will be removed from their source folders and kept in Vault Trash until I restore or permanently delete them.',
      message: `<strong>${p.total} photo${p.total === 1 ? '' : 's'}</strong> (${fmtBytes(p.total_size)}) without ${esc(peopleNames())} will be moved out of your library.`,
      details: `<span>${icon('rotate-ccw')} Restore everything in one click from Vault Trash.</span><span>${icon('info')} Synced folders (OneDrive, iCloud, Google Drive) will sync this removal to their cloud.</span>`,
    });
    if (!ok) return;
    state.busy = 'cleanup';
    setButtonLoading(btn, true, 'Moving to Vault Trash…');
    try {
      const res = await api('/api/cleanup/execute', { method: 'POST', body: { options: cleanupOptions(state.opt), expected_count: p.total } });
      state.busy = '';
      if (disposed) return;
      state.cleanPreview = null; state.cleanSig = '';
      state.cleanResult = res;
      state.expPreview = null; state.expSig = '';
      await ctx.refreshAfterMutation();
      await loadSelection();
      if (disposed) return;
      renderAll();
      if (res.moved) {
        toast(`${res.moved} photo${res.moved === 1 ? '' : 's'} moved to Vault Trash${res.failed?.length ? ` · ${res.failed.length} failed` : ''}.`, res.failed?.length ? 'warning' : 'success', 'Library tidied');
      } else {
        toast(res.failed?.[0]?.error || 'No photos were moved.', 'error', 'Nothing was moved');
      }
    } catch (err) {
      state.busy = '';
      if (disposed) return;
      if (err.status === 409) {
        toast(err.message || 'Your library changed since the preview.', 'warning', 'Let’s look again');
        try {
          const fresh = await api('/api/cleanup/preview', { method: 'POST', body: { options: cleanupOptions(state.opt) } });
          state.cleanPreview = fresh; state.cleanSig = JSON.stringify(cleanupOptions(state.opt));
        } catch { state.cleanPreview = null; state.cleanSig = ''; }
        updateCleanupPreviewSlot();
      } else {
        toast(err.message || 'Cleanup failed.', 'error');
        updateCleanupPreviewSlot();
      }
    }
  }

  async function doUndoCleanup(btn) {
    const batchId = btn.dataset.batch;
    if (!batchId) return;
    setButtonLoading(btn, true, 'Restoring…');
    try {
      const res = await api(`/api/trash/${encodeURIComponent(batchId)}/restore`, { method: 'POST' });
      if (disposed) return;
      const restored = res.restored || 0;
      if (restored) {
        state.cleanResult = null;
        await ctx.refreshAfterMutation();
        await loadSelection();
        if (disposed) return;
        renderAll();
        toast(`${restored} photo${restored === 1 ? '' : 's'} put back where they were.`, res.failed?.length ? 'warning' : 'success', 'Restored');
      } else {
        toast(res.failed?.[0]?.error || 'Nothing could be restored.', 'error');
        setButtonLoading(btn, false);
      }
    } catch (err) {
      toast(err.message || 'Could not restore those photos.', 'error');
      if (document.body.contains(btn)) setButtonLoading(btn, false);
    }
  }

  async function togglePerson(id) {
    const has = state.opt.person_ids.includes(id);
    if (has && state.opt.person_ids.length === 1) {
      toast('Keep at least one person selected.', 'warning');
      return;
    }
    state.opt.person_ids = has ? state.opt.person_ids.filter((x) => x !== id) : [...state.opt.person_ids, id];
    invalidation();
    await loadSelection();
    if (disposed) return;
    renderAll();
  }

  async function setPeople(ids) {
    state.opt.person_ids = ids;
    invalidation();
    await loadSelection();
    if (disposed) return;
    renderAll();
  }

  // ------------------------------------------------------------------ events
  pageEl.addEventListener('click', async (ev) => {
    const personBtn = ev.target.closest('[data-clean-person]');
    if (personBtn) { await togglePerson(personBtn.dataset.cleanPerson); return; }
    const peoplePreset = ev.target.closest('[data-people]');
    if (peoplePreset) {
      if (peoplePreset.dataset.people === 'all') await setPeople(enrolledPeople.map((p) => p.id));
      else if (owner && owner.enrolled) await setPeople([owner.id]);
      return;
    }
    const modeBtn = ev.target.closest('[data-seg="mode"] [data-mode]');
    if (modeBtn) {
      if (state.opt.mode === modeBtn.dataset.mode) return;
      state.opt.mode = modeBtn.dataset.mode;
      invalidation();
      renderExport();
      return;
    }
    const actionEl = ev.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (action === 'refresh-duplicates') {
      await loadDuplicates();
      if (!disposed) renderDuplicates();
      return;
    }
    if (action === 'trash-all-duplicates' || action === 'trash-group') {
      const ids = (actionEl.dataset.ids || '').split(',').filter(Boolean);
      await trashDuplicates(ids, actionEl);
      return;
    }
    if (action === 'browse-dest') {
      const chosen = await ctx.pickFolder('Choose a folder for your gathered photos');
      if (chosen) { state.opt.destination = chosen; invalidation(); renderExport(); }
    } else if (action === 'preview-export') {
      await doPreviewExport(actionEl);
    } else if (action === 'execute-export') {
      await doExecuteExport(actionEl);
    } else if (action === 'preview-cleanup') {
      await doPreviewCleanup(actionEl);
    } else if (action === 'execute-cleanup') {
      await doExecuteCleanup(actionEl);
    } else if (action === 'undo-cleanup') {
      await doUndoCleanup(actionEl);
    } else if (action === 'dismiss-result') {
      state.cleanResult = null; updateCleanupResultSlot();
    }
  });

  pageEl.addEventListener('change', (ev) => {
    const t = ev.target;
    const optKey = t.dataset?.opt;
    if (!optKey) return;
    const val = t.type === 'checkbox' ? t.checked : t.value;
    state.opt[optKey] = val;
    invalidation();
    if (optKey === 'source_id') { updateCleanupPreviewSlot(); updateCleanupResultSlot(); }
    else if (optKey === 'destination') updateExportPreviewSlot();
    else if (optKey.startsWith('include_') && optKey.endsWith('_export')) { renderExport(); }
    else { renderExport(); renderCleanup(); }
  });
  pageEl.addEventListener('input', (ev) => {
    const t = ev.target;
    const optKey = t.dataset?.opt;
    if (optKey === 'destination') {
      state.opt[optKey] = t.value;
      invalidation();
      updateExportPreviewSlot();
    }
  });

  function onPhotosChanged() {
    if (disposed) return;
    // Another page changed the library; counts refresh when this page is opened again.
  }
  window.addEventListener('fv:photos-changed', onPhotosChanged);

  await loadSelection();
  await loadDuplicates();
  if (disposed) return;
  renderAll();

  ctx.state.pageCleanup = () => {
    disposed = true;
    window.removeEventListener('fv:photos-changed', onPhotosChanged);
  };
}
