// People: enrolled people (multi-person) plus discovered face clusters.
import { api } from '../api.js';
import {
  $, esc, icon, refreshIcons, toast, promptDialog, emptyState, setButtonLoading, timeAgo, openModal, confirmDialog,
  personAvatar,
} from '../ui.js';

function enrolledCardHTML(person) {
  const name = esc(person.name);
  const photosHref = `#/my-photos?person=${encodeURIComponent(person.id)}`;
  const scanHref = `#/scan?person=${encodeURIComponent(person.id)}`;
  return `<article class="card person-card person-enrolled" data-person-id="${esc(person.id)}" style="--person-color:${esc(person.color || '#534CF5')}">
    <a class="person-cover" href="${photosHref}" aria-label="View photos with ${name}">
      ${person.cover_url ? `<img src="${esc(person.cover_url)}" alt="" loading="lazy">` : `<span class="person-cover-fallback">${icon('user-round')}</span>`}
      <span class="person-cover-shade"></span>
      <span class="person-enrolled-badge">${icon(person.is_owner ? 'user-check' : 'badge-check')}<span>${person.is_owner ? 'You' : 'Enrolled'}</span></span>
      <span class="person-photo-chip">${icon('images')}<span>${person.photo_count} photo${person.photo_count === 1 ? '' : 's'}</span></span>
    </a>
    <div class="person-body">
      <div class="person-name-row">
        <div class="person-name-copy">
          <strong class="ellipsis">${name}</strong>
          <span class="muted small">${person.sample_count} face sample${person.sample_count === 1 ? '' : 's'}${person.possible_count ? ` · ${person.possible_count} maybe` : ''}${(person.feedback?.confirm || person.feedback?.reject) ? ` · ${person.feedback.confirm || 0}✓ ${person.feedback.reject || 0}✕` : ''}</span>
        </div>
        <button type="button" class="icon-btn icon-btn-sm" data-action="rename" data-kind="enrolled" data-id="${esc(person.id)}" data-name="${name}" aria-label="Rename ${name}" title="Rename">${icon('pencil')}</button>
      </div>
      <div class="person-actions">
        <a class="btn btn-ghost btn-sm person-view-btn" href="${photosHref}">${icon('images')}<span>View photos</span></a>
        <a class="btn btn-ghost btn-sm" href="${scanHref}">${icon('scan-face')}<span>Add sample</span></a>
        <button type="button" class="icon-btn icon-btn-sm" data-action="sensitivity" data-id="${esc(person.id)}" data-name="${name}" data-threshold="${person.threshold}" data-soft="${person.soft_threshold}" aria-label="Sensitivity for ${name}" title="Per-person sensitivity">${icon('sliders-horizontal')}</button>
        ${person.is_owner ? '' : `<button type="button" class="icon-btn icon-btn-sm person-delete-btn" data-action="delete" data-kind="enrolled" data-id="${esc(person.id)}" data-name="${name}" aria-label="Remove ${name}" title="Remove person">${icon('trash-2')}</button>`}
      </div>
    </div>
  </article>`;
}

function clusterCardHTML(person) {
  const name = esc(person.display_name);
  const photosHref = `#/library?cluster=${encodeURIComponent(person.id)}&name=${encodeURIComponent(person.display_name)}`;
  return `<article class="card person-card" data-cluster="${esc(person.id)}">
    <a class="person-cover" href="${photosHref}" aria-label="View photos with ${name}">
      ${person.cover_url ? `<img src="${esc(person.cover_url)}" alt="" loading="lazy">` : `<span class="person-cover-fallback">${icon('user-round')}</span>`}
      <span class="person-cover-shade"></span>
      <span class="person-photo-chip">${icon('images')}<span>${person.photo_count} photo${person.photo_count === 1 ? '' : 's'}</span></span>
    </a>
    <div class="person-body">
      <div class="person-name-row">
        <div class="person-name-copy">
          <strong class="ellipsis">${name}</strong>
          <span class="muted small">${person.named ? 'Named' : 'Unnamed'} · ${person.face_count} face${person.face_count === 1 ? '' : 's'}</span>
        </div>
        <button type="button" class="icon-btn icon-btn-sm" data-action="rename" data-kind="cluster" data-id="${esc(person.id)}" data-name="${name}" aria-label="Rename ${name}" title="Rename">${icon('pencil')}</button>
      </div>
      <div class="person-actions">
        <a class="btn btn-ghost btn-sm person-view-btn" href="${photosHref}">${icon('images')}<span>View photos</span></a>
        <button type="button" class="btn btn-ghost btn-sm person-recognize-btn" data-action="promote" data-id="${esc(person.id)}" data-name="${esc(person.named ? person.display_name : '')}" title="Enroll this person so FaceVault recognizes them everywhere">${icon('user-plus')}<span>Recognize</span></button>
        <button type="button" class="icon-btn icon-btn-sm" data-action="split" data-id="${esc(person.id)}" data-name="${name}" aria-label="Split ${name}" title="Split faces into a new group">${icon('scissors')}</button>
        <button type="button" class="icon-btn icon-btn-sm" data-action="merge" data-id="${esc(person.id)}" data-name="${name}" aria-label="Merge ${name} into another person" title="Merge into another person">${icon('git-merge')}</button>
        <button type="button" class="icon-btn icon-btn-sm person-delete-btn" data-action="delete" data-kind="cluster" data-id="${esc(person.id)}" data-name="${name}" aria-label="Dismiss ${name}" title="Dismiss this group">${icon('x')}</button>
      </div>
    </div>
  </article>`;
}

export async function loadPeople(pageEl, ctx) {
  await ctx.refreshCore();
  let disposed = false;
  let data = null;
  let loading = true;
  let running = false;
  let error = null;

  pageEl.innerHTML = `<div class="people-page"><div id="people-content"></div></div>`;
  const content = $('#people-content', pageEl);

  function skeleton() {
    return `<div class="people-grid">${Array.from({ length: 8 }, () => '<div class="card person-card person-skeleton"><div class="skeleton person-sk-cover"></div><div class="skeleton sk-line"></div><div class="skeleton sk-line short"></div></div>').join('')}</div>`;
  }

  function render() {
    if (loading) { content.innerHTML = skeleton(); return; }
    if (error) {
      content.innerHTML = emptyState({ iconName: 'cloud-off', title: 'Could not load people', text: esc(error), action: '<button class="btn btn-primary" data-action="refresh">' + icon('refresh-cw') + '<span>Try again</span></button>' });
      refreshIcons(content);
      return;
    }
    const enrolled = data?.enrolled_people || [];
    const clusters = data?.people || [];
    const indexed = (ctx.state.profile?.summary?.total || 0) > 0;
    const stale = Boolean(data?.stale);
    const updated = data?.updated_at ? `Grouped ${timeAgo(data.updated_at)}` : 'Not grouped yet';

    const enrolledSection = enrolled.length
      ? `<div class="people-grid">${enrolled.map(enrolledCardHTML).join('')}
          <button type="button" class="card person-add-card" data-action="add-person">
            <span class="person-add-icon">${icon('user-plus')}</span>
            <strong>Add a person</strong>
            <span>Scan a new face and FaceVault will find them everywhere.</span>
          </button>
        </div>`
      : `<div class="card people-empty-card people-first-card">
          <div class="people-empty-art">${icon('scan-face')}</div>
          <span class="eyebrow">Start here</span>
          <h2>Add your first person</h2>
          <p>Scan yourself, family or friends. Each person gets a private on-device face signature, and every photo can show who is in it.</p>
          <div class="people-empty-actions">
            <a class="btn btn-primary btn-lg" href="#/scan">${icon('scan-face')}<span>Scan a face</span></a>
          </div>
        </div>`;

    let clusterBody;
    if (!clusters.length) {
      if (!indexed) {
        clusterBody = emptyState({
          iconName: 'users', title: 'No faces to group yet',
          text: 'Once your photos are indexed, FaceVault groups recurring faces it finds into people — all on this device. Faces that match your enrolled people are left out automatically.',
          action: '<a class="btn btn-primary" href="#/storage">' + icon('cloud') + '<span>Add photo sources</span></a>',
        });
      } else if (stale || !data?.updated_at) {
        clusterBody = `<div class="card people-empty-card">
          <div class="people-empty-art">${icon('users')}</div>
          <span class="eyebrow">Ready to group</span>
          <h2>Meet the other people in your photos</h2>
          <p>FaceVault can group recurring faces of friends, family and colleagues into separate people. Name them, or click “Recognize” to enroll them so they are matched everywhere.</p>
          <div class="people-empty-actions">
            <button type="button" class="btn btn-primary btn-lg" data-action="recompute" ${running ? 'disabled' : ''}>${icon('sparkles')}<span>${running ? 'Grouping faces…' : 'Group faces into people'}</span></button>
          </div>
        </div>`;
      } else {
        clusterBody = emptyState({
          iconName: 'users', title: 'No unnamed recurring faces found',
          text: 'People appear here when the same face shows up in at least two indexed photos and is not one of your enrolled people. Add more photos or run a scan, then regroup.',
          action: '<button class="btn btn-ghost" data-action="recompute" ' + (running ? 'disabled' : '') + '>' + icon('refresh-cw') + '<span>Regroup faces</span></button>',
        });
      }
    } else {
      clusterBody = `<div class="people-grid">${clusters.map(clusterCardHTML).join('')}</div>`;
    }

    content.innerHTML = `
      <section class="card people-head">
        <div class="people-head-copy">
          <div class="people-head-icon">${icon('users')}</div>
          <div>
            <span class="eyebrow">On-device face profiles</span>
            <h2>${enrolled.length ? `${enrolled.length} ${enrolled.length === 1 ? 'person' : 'people'} you recognize` : 'People in your library'}</h2>
            <p>${enrolled.length
              ? 'Every enrolled person has their own face signature. A photo can match several people at once, and you can filter photos, cleanup and exports by person.'
              : 'Enroll yourself and the people you love. FaceVault then finds everyone in every photo — privately, on this device.'}</p>
          </div>
        </div>
        <div class="people-head-actions">
          ${updated ? `<span class="people-updated">${icon('clock')}<span>${esc(updated)}</span></span>` : ''}
          <button type="button" class="btn btn-primary" data-action="add-person">${icon('user-plus')}<span>Add person</span></button>
          <button type="button" class="btn btn-ghost" data-action="recompute" ${running || !indexed ? 'disabled' : ''}>${icon(running ? 'loader-circle' : 'sparkles')}<span>${running ? 'Grouping…' : 'Regroup faces'}</span></button>
        </div>
      </section>

      <section class="people-section">
        <div class="people-section-head">
          <div><span class="eyebrow">Your people</span><h3>Enrolled &amp; recognized everywhere</h3></div>
          <span class="muted small">${enrolled.length} enrolled</span>
        </div>
        ${enrolledSection}
      </section>

      <section class="people-section">
        <div class="people-section-head">
          <div><span class="eyebrow">Discovered in your library</span><h3>Other recurring faces</h3></div>
          <span class="muted small">${clusters.length} group${clusters.length === 1 ? '' : 's'}</span>
        </div>
        ${stale && clusters.length ? `<div class="notice notice-amber people-stale">${icon('triangle-alert')}<span>Your library changed since these people were grouped. Regroup to include new faces — names you've added will be kept.<button type="button" class="btn btn-ghost btn-sm" data-action="recompute" ${running ? 'disabled' : ''}>${icon('sparkles')}<span>Regroup now</span></button></span></div>` : ''}
        ${clusterBody}
        ${clusters.length ? `<p class="people-footnote">${icon('info')} Only faces appearing in at least 2 photos are grouped. Click “Recognize” on someone to enroll them with their best faces as samples — then they are matched across your whole library.</p>` : ''}
      </section>`;
    refreshIcons(content);
  }

  async function refresh(showSkeleton = true) {
    if (showSkeleton) { loading = true; error = null; render(); }
    try {
      const res = await api('/api/people');
      if (disposed) return;
      data = res; loading = false; error = null;
      render();
    } catch (err) {
      if (disposed) return;
      loading = false; error = err.message || 'Unknown error';
      render();
    }
  }

  async function addPerson() {
    const name = await promptDialog({
      title: 'Add a person', label: 'Their name', placeholder: 'e.g. Mom, Alex, Priya',
      confirmLabel: 'Add & scan', maxLength: 40, iconName: 'user-plus',
    });
    if (name === null) return;
    if (!name.trim()) { toast('Enter a name for this person.', 'warning'); return; }
    try {
      const person = await api('/api/people', { method: 'POST', body: { name: name.trim() } });
      if (disposed) return;
      toast(`Now scan ${person.name}'s face to start finding them.`, 'success', 'Person added');
      location.hash = `#/scan?person=${encodeURIComponent(person.id)}`;
    } catch (err) { toast(err.message || 'Could not add that person.', 'error'); }
  }

  async function promoteCluster(id, currentName) {
    const name = await promptDialog({
      title: 'Recognize this person', label: 'Their name', value: currentName || '',
      placeholder: 'e.g. Mom, Alex, Priya', confirmLabel: 'Enroll person', maxLength: 40, iconName: 'user-plus',
    });
    if (name === null) return;
    if (!name.trim()) { toast('Enter a name for this person.', 'warning'); return; }
    try {
      const res = await api(`/api/people/clusters/${encodeURIComponent(id)}/promote`, { method: 'POST', body: { name: name.trim() } });
      if (disposed) return;
      toast(`${res.person.name} is now enrolled with ${res.person.sample_count} face sample${res.person.sample_count === 1 ? '' : 's'}. They will be matched across your whole library.`, 'success', 'Person enrolled');
      await ctx.refreshAfterMutation();
      if (disposed) return;
      await refresh(false);
    } catch (err) { toast(err.message || 'Could not enroll this person.', 'error'); }
  }

  function mergeCluster(id, name) {
    const others = (data?.people || []).filter((p) => p.id !== id);
    if (!others.length) { toast('There is no other group to merge with yet.', 'info'); return; }
    openModal({
      title: `Merge ${name} into…`, subtitle: 'Choose the person this group belongs to. The photos and faces are combined.',
      iconName: 'git-merge', size: 'sm',
      body: `<label class="field"><span class="field-label">Merge into</span>
        <div class="select-wrap select-wrap-block"><span class="select-icon">${icon('users')}</span>
        <select id="merge-target">${others.map((p) => `<option value="${esc(p.id)}">${esc(p.display_name)} · ${p.photo_count} photo${p.photo_count === 1 ? '' : 's'}</option>`).join('')}</select></div></label>`,
      footer: `<button class="btn btn-ghost" data-modal-close>Cancel</button><button class="btn btn-primary" id="merge-run">${icon('git-merge')}<span>Merge groups</span></button>`,
      onMount: ({ card, close }) => {
        $('#merge-run', card)?.addEventListener('click', async (ev) => {
          const target = $('#merge-target', card)?.value;
          if (!target) return;
          setButtonLoading(ev.currentTarget, true, 'Merging…');
          try {
            await api('/api/people/clusters/merge', { method: 'POST', body: { source_id: id, target_id: target } });
            close(undefined);
            if (disposed) return;
            toast('Groups merged. You can rename the combined person anytime.', 'success');
            await ctx.refreshAfterMutation();
            if (disposed) return;
            await refresh(false);
          } catch (err) {
            toast(err.message || 'Could not merge those groups.', 'error');
            setButtonLoading(ev.currentTarget, false);
          }
        });
      },
    });
  }

  function openSensitivity(id, name, threshold, soft) {
    let thr = Number(threshold) || 0.42;
    let sf = Number(soft) || 0.34;
    openModal({
      title: `Sensitivity for ${name}`, subtitle: 'Per-person thresholds. Lower = catches more hard angles; higher = fewer false positives.',
      iconName: 'sliders-horizontal', size: 'sm',
      body: `<div class="sensitivity-form">
        <div class="sensitivity-row"><div><strong>Strong match</strong><span>At or above this similarity, a photo is marked as ${esc(name)}.</span></div><div class="sensitivity-control"><input type="range" id="sens-thr" min="0.20" max="0.75" step="0.01" value="${thr}"><output id="sens-thr-val">${Math.round(thr * 100)}%</output></div></div>
        <div class="sensitivity-row"><div><strong>“Maybe” floor</strong><span>Between this and the strong threshold, photos are flagged for review.</span></div><div class="sensitivity-control"><input type="range" id="sens-soft" min="0.10" max="${(thr - 0.03).toFixed(2)}" step="0.01" value="${sf}"><output id="sens-soft-val">${Math.round(sf * 100)}%</output></div></div>
        <p class="muted small">${icon('info')} Changes apply instantly to ${esc(name)} only — no re-index needed.</p>
      </div>`,
      footer: `<button class="btn btn-ghost" data-modal-close>Cancel</button><button class="btn btn-primary" id="sens-save">${icon('check')}<span>Save sensitivity</span></button>`,
      onMount: ({ card, close }) => {
        const thrEl = $('#sens-thr', card); const softEl = $('#sens-soft', card);
        const thrVal = $('#sens-thr-val', card); const softVal = $('#sens-soft-val', card);
        const sync = () => {
          thr = Number(thrEl.value); sf = Math.min(Number(softEl.value), thr - 0.03);
          softEl.max = Math.max(0.10, thr - 0.03).toFixed(2); softEl.value = String(sf);
          thrVal.textContent = `${Math.round(thr * 100)}%`; softVal.textContent = `${Math.round(sf * 100)}%`;
        };
        thrEl.addEventListener('input', sync); softEl.addEventListener('input', sync);
        $('#sens-save', card)?.addEventListener('click', async (ev) => {
          setButtonLoading(ev.currentTarget, true, 'Saving…');
          try {
            await api(`/api/people/${encodeURIComponent(id)}`, { method: 'PATCH', body: { threshold: thr, soft_threshold: sf } });
            close(undefined);
            if (disposed) return;
            toast(`Sensitivity updated for ${name}.`, 'success');
            await ctx.refreshAfterMutation();
            if (disposed) return;
            await refresh(false);
          } catch (err) { toast(err.message || 'Could not save sensitivity.', 'error'); setButtonLoading(ev.currentTarget, false); }
        });
      },
    });
  }

  async function openSplit(id, name) {
    let faces = [];
    try {
      const res = await api(`/api/people/clusters/${encodeURIComponent(id)}/faces`);
      faces = res.faces || [];
    } catch (err) { toast(err.message || 'Could not load this group.', 'error'); return; }
    if (faces.length < 2) { toast('This group needs at least two faces to split.', 'info'); return; }
    openModal({
      title: `Split ${name}`, subtitle: 'Select the faces that belong to a different person. They will move into a new group.',
      iconName: 'scissors', size: 'md',
      body: `<div class="split-grid">${faces.map((f) => `<label class="split-face">
        <input type="checkbox" value="${esc(f.id)}">
        <span class="split-face-img"><img src="${esc(f.thumb_url)}" alt="" loading="lazy"><em>${Math.round(f.quality)}</em></span>
        <span class="split-face-name ellipsis" title="${esc(f.filename)}">${esc(f.filename)}</span>
      </label>`).join('')}</div>
        <label class="field split-name-field"><span class="field-label">Name for the new group <span class="optional">optional</span></span><input class="input" id="split-name" placeholder="e.g. Alex" maxlength="40" autocomplete="off"></label>`,
      footer: `<button class="btn btn-ghost" data-modal-close>Cancel</button><button class="btn btn-primary" id="split-run">${icon('scissors')}<span>Split selected faces</span></button>`,
      onMount: ({ card, close }) => {
        $('#split-run', card)?.addEventListener('click', async (ev) => {
          const ids = Array.from(card.querySelectorAll('.split-face input:checked')).map((i) => i.value);
          if (!ids.length) { toast('Select at least one face to split off.', 'warning'); return; }
          if (ids.length === faces.length) { toast('Leave at least one face in the original group.', 'warning'); return; }
          setButtonLoading(ev.currentTarget, true, 'Splitting…');
          try {
            await api(`/api/people/clusters/${encodeURIComponent(id)}/split`, { method: 'POST', body: { face_ids: ids, name: ($('#split-name', card)?.value || '').trim() || null } });
            close(undefined);
            if (disposed) return;
            toast(`${ids.length} face${ids.length === 1 ? '' : 's'} moved into a new group.`, 'success', 'Group split');
            await ctx.refreshAfterMutation();
            if (disposed) return;
            await refresh(false);
          } catch (err) { toast(err.message || 'Could not split this group.', 'error'); setButtonLoading(ev.currentTarget, false); }
        });
      },
    });
  }

  content.addEventListener('click', async (ev) => {
    const refreshBtn = ev.target.closest('[data-action="refresh"]');
    if (refreshBtn) { await refresh(); return; }

    if (ev.target.closest('[data-action="add-person"]')) { await addPerson(); return; }

    const renameBtn = ev.target.closest('[data-action="rename"]');
    if (renameBtn) {
      const id = renameBtn.dataset.id;
      const current = renameBtn.dataset.name || '';
      const input = await promptDialog({
        title: 'Name this person', label: 'Name', value: current.startsWith('Person ') ? '' : current,
        placeholder: 'e.g. Mom, Alex, Work team', confirmLabel: 'Save name', maxLength: 40, iconName: 'user-round',
      });
      if (input === null) return;
      try {
        await api(`/api/people/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name: input } });
        if (disposed) return;
        toast(input ? `Saved as “${input}”.` : 'Name cleared.', 'success');
        await ctx.refreshAfterMutation();
        if (disposed) return;
        await refresh(false);
      } catch (err) { toast(err.message || 'Could not rename this person.', 'error'); }
      return;
    }

    const sensBtn = ev.target.closest('[data-action="sensitivity"]');
    if (sensBtn) { openSensitivity(sensBtn.dataset.id, sensBtn.dataset.name || 'this person', sensBtn.dataset.threshold, sensBtn.dataset.soft); return; }

    const splitBtn = ev.target.closest('[data-action="split"]');
    if (splitBtn) { await openSplit(splitBtn.dataset.id, splitBtn.dataset.name || 'this group'); return; }

    const promoteBtn = ev.target.closest('[data-action="promote"]');
    if (promoteBtn) { await promoteCluster(promoteBtn.dataset.id, promoteBtn.dataset.name || ''); return; }

    const mergeBtn = ev.target.closest('[data-action="merge"]');
    if (mergeBtn) { mergeCluster(mergeBtn.dataset.id, mergeBtn.dataset.name || 'this group'); return; }

    const deleteBtn = ev.target.closest('[data-action="delete"]');
    if (deleteBtn) {
      const id = deleteBtn.dataset.id;
      const kind = deleteBtn.dataset.kind;
      const name = deleteBtn.dataset.name || 'this person';
      const ok = await confirmDialog({
        title: kind === 'enrolled' ? `Remove ${name}?` : `Dismiss ${name}?`,
        tone: 'danger', iconName: 'trash-2', confirmLabel: kind === 'enrolled' ? `Remove ${name}` : 'Dismiss group',
        requireCheck: kind === 'enrolled' ? 'I understand their face samples will be deleted from this device. Photos and other people are kept.' : null,
        message: kind === 'enrolled'
          ? 'Their face signature is removed and photos stop being matched to them. You can add them again anytime.'
          : 'This only removes the unnamed group. The photos and faces stay in your library and can be regrouped later.',
      });
      if (!ok) return;
      try {
        await api(`/api/people/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (disposed) return;
        toast(kind === 'enrolled' ? `${name} was removed.` : 'Group dismissed.', 'success');
        await ctx.refreshAfterMutation();
        if (disposed) return;
        await refresh(false);
      } catch (err) { toast(err.message || 'Could not remove that person.', 'error'); }
      return;
    }

    const recomputeBtn = ev.target.closest('[data-action="recompute"]');
    if (recomputeBtn) {
      if (running) return;
      running = true;
      content.querySelectorAll('[data-action="recompute"]').forEach((b) => { b.disabled = true; });
      render();
      try {
        const res = await api('/api/people/recompute', { method: 'POST' });
        if (disposed) return;
        running = false;
        await ctx.refreshAfterMutation();
        if (disposed) return;
        const bits = [];
        if (res.clusters) bits.push(`${res.clusters} ${res.clusters === 1 ? 'group' : 'groups'} found from ${res.faces_grouped} face${res.faces_grouped === 1 ? '' : 's'}`);
        else bits.push('No unnamed recurring faces found — faces need to appear in at least 2 photos');
        if (res.enrolled_faces_excluded || res.owner_faces_excluded) bits.push(`${res.enrolled_faces_excluded || res.owner_faces_excluded} face${(res.enrolled_faces_excluded || res.owner_faces_excluded) === 1 ? '' : 's'} of enrolled people excluded`);
        toast(bits.join(' · '), res.clusters ? 'success' : 'info', 'Grouping complete');
        await refresh(false);
      } catch (err) {
        if (disposed) return;
        running = false;
        toast(err.message || 'Could not group faces right now.', 'error');
        await refresh(false);
      }
    }
  });

  await refresh();
  ctx.state.pageCleanup = () => { disposed = true; };
}
