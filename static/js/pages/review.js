// Review Studio: confirm or reject "Maybe" photos. Every answer teaches FaceVault.
import { api, qs } from '../api.js';
import {
  $, $$, esc, icon, refreshIcons, toast, emptyState, setButtonLoading, personAvatar, scoreRing, scorePct,
} from '../ui.js';

export async function loadReview(pageEl, ctx) {
  await ctx.refreshCore();
  const people = (ctx.state.profile?.people || []).filter((p) => p.enrolled);
  const owner = people.find((p) => p.is_owner) || people[0];
  let personId = owner?.id || '';
  let queue = [];
  let index = 0;
  let total = 0;
  let counts = { possible: 0 };
  let feedback = { confirm: 0, reject: 0 };
  let loading = true;
  let busy = false;
  let error = null;
  let lastAction = null;
  let disposed = false;

  pageEl.innerHTML = `<div class="review-page"><div id="review-content"></div></div>`;
  const content = $('#review-content', pageEl);

  const person = () => people.find((p) => p.id === personId) || owner;
  const who = () => { const p = person(); return p?.is_owner ? 'you' : (p?.name || 'this person'); };
  const whoCap = () => { const p = person(); return p?.is_owner ? 'You' : (p?.name || 'Person'); };

  function personChips() {
    return `<div class="review-people">${people.map((p) => `<button type="button" class="review-person-chip ${p.id === personId ? 'active' : ''}" data-review-person="${esc(p.id)}">
      ${personAvatar(p)}
      <span><strong>${esc(p.name)}${p.is_owner ? ' <em>you</em>' : ''}</strong><span>${p.possible_count || 0} to review</span></span>
    </button>`).join('')}</div>`;
  }

  function render() {
    if (loading) {
      content.innerHTML = `<div class="review-loading"><span class="spinner spinner-lg"></span><span>Finding the close calls…</span></div>`;
      return;
    }
    if (error) {
      content.innerHTML = emptyState({ iconName: 'cloud-off', title: 'Could not load Review Studio', text: esc(error), action: '<button class="btn btn-primary" data-review-retry>' + icon('refresh-cw') + '<span>Try again</span></button>' });
      refreshIcons(content);
      return;
    }
    const p = person();
    const item = queue[index] || null;
    const remaining = Math.max(0, total - index);
    const header = `<section class="card review-head">
      <div class="review-head-copy">
        <div class="review-head-icon">${icon('badge-check')}</div>
        <div>
          <span class="eyebrow">Review Studio · active learning</span>
          <h2>Teach FaceVault who's who</h2>
          <p>Confirm the close calls and reject the mistakes. Every answer becomes a new sample or a hard negative, so matching gets sharper for ${esc(who())} as you go.</p>
        </div>
      </div>
      <div class="review-head-stats">
        <span class="review-stat"><strong>${counts.possible || 0}</strong><span>maybe ${esc(who())}</span></span>
        <span class="review-stat tone-mint"><strong>${feedback.confirm || 0}</strong><span>confirmed</span></span>
        <span class="review-stat tone-coral"><strong>${feedback.reject || 0}</strong><span>rejected</span></span>
      </div>
    </section>
    <section class="review-people-card card">
      <div class="review-people-head"><span class="eyebrow">Reviewing for</span><span class="muted small">${people.length} enrolled ${people.length === 1 ? 'person' : 'people'}</span></div>
      ${personChips()}
    </section>`;

    if (!people.length) {
      content.innerHTML = header + emptyState({ iconName: 'scan-face', title: 'Add a person first', text: 'Review Studio works on “Maybe” photos for an enrolled person. Scan a face, then come back.', action: '<a class="btn btn-primary" href="#/scan">' + icon('scan-face') + '<span>Scan a face</span></a>' });
      refreshIcons(content);
      return;
    }
    if (!item) {
      content.innerHTML = header + `<div class="card review-done">
        <div class="review-done-art">${icon('party-popper')}</div>
        <span class="eyebrow">All caught up</span>
        <h2>${total === 0 ? `No “Maybe ${esc(who())}” photos right now` : `You reviewed every close call for ${esc(who())}`}</h2>
        <p>${total === 0 ? 'When a photo is similar but not confident enough, it will land here for a quick decision.' : 'Your answers are already improving matching. New close calls will appear here after the next scan.'}</p>
        <div class="review-done-actions">
          <a class="btn btn-primary" href="#/my-photos?person=${encodeURIComponent(p.id)}">${icon('images')}<span>Open ${p.is_owner ? 'My Photos' : `${esc(p.name)}'s photos`}</span></a>
          <a class="btn btn-ghost" href="#/library?person=${encodeURIComponent(p.id)}&filter=possible">${icon('library')}<span>Browse library</span></a>
          ${lastAction ? `<button type="button" class="btn btn-ghost" data-review-action="undo">${icon('undo-2')}<span>Undo last</span></button>` : ''}
        </div>
      </div>`;
      refreshIcons(content);
      return;
    }

    const faceId = item.best_face_id;
    const pct = scorePct(item.score);
    const progress = total > 0 ? Math.min(100, Math.round((index / total) * 100)) : 0;
    content.innerHTML = header + `
      <section class="card review-stage">
        <div class="review-progress-row">
          <span class="review-counter">Photo <strong>${index + 1}</strong> of <strong>${total}</strong></span>
          <div class="progress review-progress"><span style="width:${progress}%"></span></div>
          <span class="review-remaining">${remaining} left</span>
        </div>
        <div class="review-body">
          <div class="review-photo">
            <img src="/api/photos/${encodeURIComponent(item.id)}/preview" alt="${esc(item.filename)}" draggable="false">
            <span class="review-photo-tag">${icon('images')}<span>${esc(item.filename)}</span></span>
          </div>
          <aside class="review-side">
            <div class="review-face-card">
              <div class="review-face-img">
                ${faceId ? `<img src="/api/faces/${encodeURIComponent(faceId)}/thumb" alt="Face crop">` : `<span>${icon('user-round')}</span>`}
              </div>
              <div class="review-face-copy">
                <span class="eyebrow">Is this ${esc(who())}?</span>
                <h3>${esc(item.filename)}</h3>
                <div class="review-score-row">
                  ${scoreRing(item.score, 'amber')}
                  <div><strong>${pct !== null ? `${pct}% similar` : 'Close call'}</strong><span>Below the strong-match threshold</span></div>
                </div>
              </div>
            </div>
            <div class="review-actions">
              <button type="button" class="btn btn-primary btn-lg review-btn-yes" data-review-action="confirm" ${busy ? 'disabled' : ''}>${icon('check')}<span>Yes, that's ${esc(who())}</span><kbd>Y</kbd></button>
              <button type="button" class="btn btn-danger-soft btn-lg review-btn-no" data-review-action="reject" ${busy ? 'disabled' : ''}>${icon('x')}<span>No, not ${esc(who())}</span><kbd>N</kbd></button>
              <div class="review-secondary-actions">
                <button type="button" class="btn btn-ghost btn-sm" data-review-action="skip" ${busy ? 'disabled' : ''}>${icon('skip-forward')}<span>Skip</span><kbd>S</kbd></button>
                <button type="button" class="btn btn-ghost btn-sm" data-review-action="undo" ${(!lastAction || busy) ? 'disabled' : ''}>${icon('undo-2')}<span>Undo last</span><kbd>U</kbd></button>
              </div>
            </div>
            <p class="review-hint">${icon('sparkles')} <span><strong>Yes</strong> adds this face as a new sample. <strong>No</strong> remembers it as a hard negative so similar faces stop matching ${esc(who())}.</span></p>
          </aside>
        </div>
      </section>`;
    refreshIcons(content);
  }

  async function loadQueue(showLoading = true) {
    if (!personId) { loading = false; render(); return; }
    if (showLoading) { loading = true; error = null; render(); }
    try {
      const res = await api(`/api/review/queue${qs({ person_id: personId, limit: 40 })}`);
      if (disposed) return;
      queue = res.items || [];
      index = 0;
      total = res.total || queue.length;
      counts = res.counts || { possible: total };
      feedback = res.feedback || { confirm: 0, reject: 0 };
      loading = false; error = null; lastAction = null;
      render();
    } catch (err) {
      if (disposed) return;
      loading = false; error = err.message || 'Unknown error';
      render();
    }
  }

  async function act(action) {
    if (busy) return;
    if (action === 'skip') {
      if (index < queue.length - 1) { index += 1; render(); }
      else { await loadQueue(false); }
      return;
    }
    if (action === 'undo') {
      if (!lastAction) return;
      busy = true; render();
      try {
        await api(`/api/feedback/${lastAction.feedbackId}`, { method: 'DELETE' });
        if (disposed) return;
        queue.splice(index, 0, lastAction.item);
        total = Math.max(total, index + 1);
        lastAction = null;
        busy = false;
        toast('Correction undone. The photo is back in the queue.', 'info');
        await ctx.refreshCore().catch(() => {});
        if (disposed) return;
        render();
      } catch (err) {
        busy = false;
        toast(err.message || 'Could not undo that correction.', 'error');
        render();
      }
      return;
    }
    const item = queue[index];
    if (!item) return;
    const p = person();
    busy = true; render();
    try {
      const res = await api('/api/feedback', { method: 'POST', body: { person_id: p.id, photo_id: item.id, face_id: item.best_face_id || null, label: action } });
      if (disposed) return;
      lastAction = { feedbackId: res.feedback_id, item, action };
      queue.splice(index, 1);
      total = Math.max(0, total - 1);
      counts.possible = Math.max(0, (counts.possible || 0) - 1);
      feedback = res.profile?.feedback || feedback;
      if (action === 'confirm') feedback.confirm = (feedback.confirm || 0) + 1; else feedback.reject = (feedback.reject || 0) + 1;
      busy = false;
      toast(action === 'confirm' ? `Added as a new sample for ${who()}.` : `Got it — similar faces won't match ${who()}.`, 'success', action === 'confirm' ? 'Confirmed' : 'Rejected');
      await ctx.refreshCore().catch(() => {});
      if (disposed) return;
      if (index >= queue.length && queue.length === 0) {
        // Fetch the next batch if the server still has more.
        const res2 = await api(`/api/review/queue${qs({ person_id: personId, limit: 40 })}`);
        if (disposed) return;
        queue = res2.items || [];
        index = 0;
        total = res2.total || queue.length;
        counts = res2.counts || counts;
        feedback = res2.feedback || feedback;
      }
      render();
    } catch (err) {
      busy = false;
      toast(err.message || 'Could not save that correction.', 'error');
      render();
    }
  }

  content.addEventListener('click', async (ev) => {
    const personBtn = ev.target.closest('[data-review-person]');
    if (personBtn) {
      if (busy || personBtn.dataset.reviewPerson === personId) return;
      personId = personBtn.dataset.reviewPerson;
      await loadQueue();
      return;
    }
    if (ev.target.closest('[data-review-retry]')) { await loadQueue(); return; }
    const actionBtn = ev.target.closest('[data-review-action]');
    if (actionBtn) { await act(actionBtn.dataset.reviewAction); }
  });

  function onKey(ev) {
    if (disposed || busy) return;
    if (document.querySelector('.modal-backdrop') || document.querySelector('.lightbox')) return;
    const tag = (ev.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    const key = ev.key.toLowerCase();
    if (key === 'y') { ev.preventDefault(); act('confirm'); }
    else if (key === 'n') { ev.preventDefault(); act('reject'); }
    else if (key === 's' || key === 'arrowright') { ev.preventDefault(); act('skip'); }
    else if (key === 'u') { ev.preventDefault(); act('undo'); }
  }
  window.addEventListener('keydown', onKey);

  await loadQueue();
  ctx.state.pageCleanup = () => {
    disposed = true;
    window.removeEventListener('keydown', onKey);
  };
}
