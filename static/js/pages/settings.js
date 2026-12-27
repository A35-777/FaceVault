// Settings: profile name, match sensitivity, privacy details and session.
import { api } from '../api.js';
import {
  $, $$, esc, icon, refreshIcons, toast, confirmDialog, setButtonLoading, fmtBytes, fmtDateTime, promptDialog, personAvatar,
} from '../ui.js';

const PRESET_COPY = {
  strict: { label: 'Strict', text: 'Fewer mistakes. Only clear matches count as you; borderline photos land in “Maybe you”.' },
  balanced: { label: 'Balanced', text: 'Recommended. Good balance of confidence and coverage for most libraries.' },
  lenient: { label: 'Lenient', text: 'Catches more hard angles and lighting, with more “Maybe you” photos to review.' },
};

function presetFor(profile) {
  const presets = profile.presets || {};
  for (const [key, val] of Object.entries(presets)) {
    if (Math.abs(val.threshold - profile.threshold) < 0.006 && Math.abs(val.soft_threshold - profile.soft_threshold) < 0.006) return key;
  }
  return 'custom';
}

function pct(v) { return `${Math.round(Number(v) * 100)}%`; }

export async function loadSettings(view, ctx) {
  await ctx.refreshCore();
  let disposed = false;
  const info = ctx.state.info || {};
  const dash = ctx.state.dashboard || {};
  const infoLocal = Boolean(info.local_mode);

  const s = {
    name: ctx.state.profile?.name || 'Me',
    threshold: ctx.state.profile?.threshold ?? 0.42,
    soft: ctx.state.profile?.soft_threshold ?? 0.34,
    saving: false, resetting: false,
  };

  view.innerHTML = `<div class="settings-page"><div id="settings-content"></div></div>`;
  const content = $('#settings-content', view);

  function dirty() {
    const p = ctx.state.profile || {};
    return (s.name.trim() || 'Me') !== (p.name || 'Me')
      || Math.abs(s.threshold - (p.threshold ?? 0.42)) > 0.0005
      || Math.abs(s.soft - (p.soft_threshold ?? 0.34)) > 0.0005;
  }

  function render() {
    const prof = ctx.state.profile || {};
    const samples = prof.samples || [];
    const summary = prof.summary || {};
    const people = prof.people || [];
    const enrolledPeople = people.filter((p) => p.enrolled);
    const accuracy = prof.accuracy || {};
    const preset = presetFor({ ...prof, threshold: s.threshold, soft_threshold: s.soft, presets: prof.presets });
    const changed = dirty();
    const cards = (prof.presets || { strict: { threshold: 0.48 }, balanced: { threshold: 0.42 }, lenient: { threshold: 0.36 } });

    content.innerHTML = `
      ${accuracy.pending_upgrade ? `<div class="notice notice-amber settings-accuracy-notice">${icon('sparkles')}<span><strong>Upgrade available.</strong> ${accuracy.pending_faces ? `${accuracy.pending_faces} face${accuracy.pending_faces === 1 ? ' was' : 's were'} indexed with the older engine. ` : ''}${accuracy.pending_photos ? `${accuracy.pending_photos} photo${accuracy.pending_photos === 1 ? '' : 's'} need sharpness &amp; duplicate hashes. ` : ''}Run a library scan to refresh accuracy, blurry cleanup and near-duplicate detection. <a class="link-inline" href="#/overview">Go to Overview ${icon('arrow-right')}</a></span></div>` : ''}
      <div class="settings-grid">
        <div class="settings-col">
          <section class="card settings-card">
            <div class="settings-card-head">
              <span class="settings-icon tone-indigo">${icon('fingerprint')}</span>
              <div><span class="eyebrow">Recognition</span><h3>Face profiles &amp; match sensitivity</h3></div>
            </div>

            <div class="settings-block">
              <div class="settings-block-head">
                <strong>People in your vault</strong>
                <span class="badge badge-violet">${icon('users')}<span>${enrolledPeople.length} enrolled</span></span>
              </div>
              <div class="settings-people">
                ${people.map((p) => `<a class="settings-person ${p.enrolled ? '' : 'is-empty'}" href="#/scan?person=${encodeURIComponent(p.id)}">
                  ${personAvatar(p)}
                  <span class="settings-person-copy"><strong>${esc(p.name)}${p.is_owner ? ' <em>you</em>' : ''}</strong><span>${p.enrolled ? `${p.sample_count} sample${p.sample_count === 1 ? '' : 's'} · ${p.photo_count || 0} photo${p.photo_count === 1 ? '' : 's'}` : 'Not scanned yet'}</span></span>
                </a>`).join('')}
                <a class="settings-person settings-person-add" href="#/scan?add=1">${icon('user-plus')}<span class="settings-person-copy"><strong>Add person</strong><span>Scan a new face</span></span></a>
              </div>
            </div>

            <div class="settings-block">
              <label class="field">
                <span class="field-label">Your display name</span>
                <div class="input-row">
                  <input class="input" id="set-name" value="${esc(s.name)}" maxlength="40" placeholder="How should FaceVault greet you?" autocomplete="off">
                </div>
                <span class="field-hint">Used in greetings and labels like “With <em>you</em>”. It never leaves this device.</span>
              </label>
            </div>

            <div class="settings-block">
              <div class="settings-block-head">
                <strong>Match sensitivity</strong>
                <span class="muted small">${enrolledPeople.length ? 'Changes apply to everyone instantly — nothing is re-indexed.' : 'Scan a face first to start matching.'}</span>
              </div>
              <div class="preset-grid" role="group" aria-label="Sensitivity preset">
                ${['strict', 'balanced', 'lenient'].map((key) => `
                  <button type="button" class="preset-card ${preset === key ? 'active' : ''}" data-preset="${key}">
                    <span class="preset-radio">${icon('check')}</span>
                    <strong>${PRESET_COPY[key].label}</strong>
                    <span>${PRESET_COPY[key].text}</span>
                    <em>${Math.round(cards[key].threshold * 100)}% strong · ${Math.round(cards[key].soft_threshold * 100)}% maybe</em>
                  </button>`).join('')}
              </div>
            </div>

            <div class="settings-block">
              <div class="settings-block-head">
                <strong>Fine tune thresholds</strong>
                <span class="badge badge-${preset === 'custom' ? 'amber' : 'violet'}">${icon(preset === 'custom' ? 'sliders-horizontal' : 'sparkles')}<span>${preset === 'custom' ? 'Custom' : `${PRESET_COPY[preset].label} preset`}</span></span>
              </div>
              <div class="meter" aria-hidden="true">
        <div class="meter-track">
          <span class="meter-zone zone-not" style="width:${Math.max(0, Math.min(100, s.soft * 100))}%">Not matched</span>
          <span class="meter-zone zone-maybe" style="width:${Math.max(0, Math.min(100, (s.threshold - s.soft) * 100))}%">Maybe</span>
          <span class="meter-zone zone-me" style="width:${Math.max(0, Math.min(100, (1 - s.threshold) * 100))}%">Match</span>
        </div>
        <div class="meter-legend"><span><i class="zone-not"></i>Not matched</span><span><i class="zone-maybe"></i>Maybe</span><span><i class="zone-me"></i>Match</span></div>
        <div class="meter-marks"><span>0%</span><span>Similarity to a person's face signature</span><span>100%</span></div>
      </div>
              <div class="slider-row">
                <div class="slider-copy"><strong>${icon('user-check')} Strong match — confident hit</strong><span>At or above this similarity, a photo is marked as that person.</span></div>
                <div class="slider-control">
                  <input type="range" id="set-thr" min="0.20" max="0.75" step="0.01" value="${s.threshold}" aria-label="Strong match threshold">
                  <output class="slider-value" id="set-thr-val">${Math.round(s.threshold * 100)}%</output>
                </div>
              </div>
              <div class="slider-row">
                <div class="slider-copy"><strong>${icon('circle-help')} “Maybe” floor</strong><span>Between this and the strong threshold, photos are flagged for review.</span></div>
                <div class="slider-control">
                  <input type="range" id="set-soft" min="0.10" max="${(s.threshold - 0.03).toFixed(2)}" step="0.01" value="${s.soft}" aria-label="Maybe you floor">
                  <output class="slider-value" id="set-soft-val">${Math.round(s.soft * 100)}%</output>
                </div>
              </div>
              <div class="settings-save-row">
                <button type="button" class="btn btn-primary" id="set-save" ${!changed || s.saving ? 'disabled' : ''}>${icon('check')}<span>${s.saving ? 'Saving…' : changed ? 'Apply changes' : 'Saved'}</span></button>
                ${changed ? `<button type="button" class="btn btn-ghost" id="set-revert">Discard</button>` : ''}
              </div>
            </div>
          </section>

          <section class="card settings-card">
            <div class="settings-card-head">
              <span class="settings-icon tone-mint">${icon('scan-face')}</span>
              <div><span class="eyebrow">Your face samples</span><h3>${samples.length} sample${samples.length === 1 ? '' : 's'} in your profile</h3></div>
              <a class="btn btn-ghost btn-sm settings-head-link" href="#/scan">${icon('scan-face')}<span>Manage in Face Scan</span></a>
            </div>
            ${samples.length ? `<div class="settings-samples">${samples.map((x, i) => `<div class="settings-sample" title="Quality ${Math.round(x.quality)}/100"><img src="${esc(x.thumb_url)}" alt="Face sample ${i + 1}" loading="lazy"><span>${Math.round(x.quality)}</span></div>`).join('')}</div>
              <p class="muted small">More angles mean better coverage in sunglasses, side profiles and tricky lighting. Every sample counts, and each other person has their own sample bank in Face Scan.</p>`
              : `<div class="settings-samples-empty">${icon('scan-face')}<span>No face samples for you yet. Scan your face to unlock your matches, or add other people in Face Scan.</span><a class="btn btn-primary btn-sm" href="#/scan">${icon('camera')}<span>Scan my face</span></a></div>`}
            <div class="divider"></div>
            <div class="settings-summary-row">
              <span>${icon('user-check')} <strong>${summary.with_me || 0}</strong> with you</span>
              <span>${icon('circle-help')} <strong>${summary.possible || 0}</strong> maybe you</span>
              <span>${icon('user-x')} <strong>${(summary.without_me || 0) + (summary.no_face || 0)}</strong> without you</span>
              <span>${icon('images')} <strong>${summary.total || 0}</strong> indexed</span>
            </div>
          </section>

          <section class="card settings-card settings-danger">
            <div class="settings-card-head">
              <span class="settings-icon tone-red">${icon('triangle-alert')}</span>
              <div><span class="eyebrow">Danger zone</span><h3>Reset your face profile</h3></div>
            </div>
            <p class="settings-danger-text">Removes your face samples and your face signature from this device. Your indexed photos, thumbnails and every other enrolled person stay — only your own matching stops until you scan again. ${(summary.with_me || 0) + (summary.possible || 0) ? 'Photos currently marked as you will return to unclassified.' : ''}</p>
            <div class="settings-danger-actions">
              <button type="button" class="btn btn-danger-soft" id="set-reset" ${!samples.length || s.resetting ? 'disabled' : ''}>${icon('trash-2')}<span>${s.resetting ? 'Resetting…' : 'Reset face profile'}</span></button>
              <span class="muted small">${icon('rotate-ccw')} You can re-scan anytime.</span>
            </div>
          </section>
        </div>

        <div class="settings-col settings-col-side">
          <section class="card settings-card">
            <div class="settings-card-head">
              <span class="settings-icon tone-sky">${icon('shield-check')}</span>
              <div><span class="eyebrow">Privacy</span><h3>Private by design</h3></div>
            </div>
            <ul class="privacy-list">
              <li>${icon('cpu')}<div><strong>Face matching runs on this device</strong><span>Detection, flip-enhanced embeddings, multi-prototype matching and people grouping all happen locally. No account, no cloud AI, no telemetry.</span></div></li>
              <li>${icon('wifi-off')}<div><strong>Works fully offline</strong><span>${infoLocal ? 'The desktop app needs no internet connection.' : 'On a local network the page keeps working even without internet.'} FaceVault reads local folders and already-synced folders only — no cloud login, no uploads.</span></div></li>
              <li>${icon('image')}<div><strong>Your originals stay put</strong><span>FaceVault only reads your photos to build thumbnails and face signatures. Files change only when you clean up, move or gather them.</span></div></li>
              <li>${icon('key-round')}<div><strong>Access key protection</strong><span>${info.auth_required ? 'This session is protected by an access key. Keep it private.' : 'Access keys are optional for local use. Running on a network or server? Start with --access-key or --server to protect it.'}</span></div></li>
            </ul>
          </section>

          <section class="card settings-card">
            <div class="settings-card-head">
              <span class="settings-icon tone-violet">${icon('database')}</span>
              <div><span class="eyebrow">Storage &amp; data</span><h3>Where FaceVault keeps things</h3></div>
            </div>
            <dl class="settings-rows">
              <div class="settings-row"><dt>${icon('hard-drive')} Data folder</dt><dd><span class="mono ellipsis" title="${esc(info.data_dir || dash.data_dir || '')}">${esc(info.data_dir || dash.data_dir || '—')}</span></dd></div>
              <div class="settings-row"><dt>${icon('chart-pie')} Data used</dt><dd>${fmtBytes(dash.data_bytes || 0)} <span class="muted">(thumbnails, cache, database)</span></dd></div>
              <div class="settings-row"><dt>${icon('folder-sync')} “My Photos” export folder</dt><dd><span class="mono ellipsis" title="${esc(info.export_dir || dash.export_dir || '')}">${esc(info.export_dir || dash.export_dir || '—')}</span></dd></div>
              <div class="settings-row"><dt>${icon('trash-2')} Vault Trash</dt><dd>${dash.trash_items || 0} item${(dash.trash_items || 0) === 1 ? '' : 's'} · ${fmtBytes(dash.trash_bytes || 0)} <a class="link-inline" href="#/trash">Open</a></dd></div>
              <div class="settings-row"><dt>${icon('folder')} Folders connected</dt><dd>${(dash.sources || []).length} · last scan ${dash.last_scan ? esc(fmtDateTime(dash.last_scan)) : 'not yet'}</dd></div>
              <div class="settings-row"><dt>${icon('badge-check')} Review corrections</dt><dd>${prof.feedback?.confirm || 0} confirmed · ${prof.feedback?.reject || 0} rejected <a class="link-inline" href="#/review">Open Review</a></dd></div>
            </dl>
            ${infoLocal ? `<div class="settings-inline-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-open-dir="data">${icon('folder-open')}<span>Open data folder</span></button>
              <button type="button" class="btn btn-ghost btn-sm" data-open-dir="export">${icon('folder-open')}<span>Open export folder</span></button>
            </div>` : `<p class="muted small">${icon('info')} Server mode: data lives on the server at the path above. Back up that folder to keep your index and Vault Trash.</p>`}
          </section>

          <section class="card settings-card">
            <div class="settings-card-head">
              <span class="settings-icon tone-slate">${icon('info')}</span>
              <div><span class="eyebrow">About</span><h3>FaceVault v${esc(info.version || '1.0.0')}</h3></div>
            </div>
            <dl class="settings-rows">
              <div class="settings-row"><dt>${icon('monitor-smartphone')} Mode</dt><dd>${infoLocal ? 'Native desktop / local mode' : 'Server mode (web &amp; LAN)'}</dd></div>
              <div class="settings-row"><dt>${icon('cpu')} Face engine</dt><dd>YuNet detection + SFace recognition · ONNX on-device</dd></div>
              <div class="settings-row"><dt>${icon('sparkles')} Accuracy engine</dt><dd>Flip-enhanced embeddings · multi-view detection · multi-prototype matching · active learning · v${esc(String(accuracy.embedding_version || 2))}</dd></div>
              <div class="settings-row"><dt>${icon('users')} People</dt><dd>${enrolledPeople.length} enrolled · ${people.length - enrolledPeople.length} waiting for a scan</dd></div>
              <div class="settings-row"><dt>${icon('globe')} Platform</dt><dd>${esc(info.platform || '—')}${info.auth_required ? ' · access key on' : ''}</dd></div>
            </dl>
            ${info.auth_required ? `<div class="settings-inline-actions"><button type="button" class="btn btn-ghost btn-sm" id="set-logout">${icon('log-out')}<span>Lock this session</span></button><span class="muted small">You'll need the access key to get back in.</span></div>` : ''}
          </section>
        </div>
      </div>`;
    refreshIcons(content);
    bind();
  }

  function updateMeter() {
    const zones = $$('.meter-zone', content);
    if (zones.length === 3) {
      zones[0].style.width = `${Math.max(0, Math.min(100, s.soft * 100))}%`;
      zones[1].style.width = `${Math.max(0, Math.min(100, (s.threshold - s.soft) * 100))}%`;
      zones[2].style.width = `${Math.max(0, Math.min(100, (1 - s.threshold) * 100))}%`;
    }
    const thrVal = $('#set-thr-val', content); if (thrVal) thrVal.textContent = Math.round(s.threshold * 100) + '%';
    const softVal = $('#set-soft-val', content); if (softVal) softVal.textContent = Math.round(s.soft * 100) + '%';
    const preset = presetFor({ ...ctx.state.profile, threshold: s.threshold, soft_threshold: s.soft });
    $$('.preset-card', content).forEach((b) => b.classList.toggle('active', b.dataset.preset === preset));
    const badgeHost = content.querySelector('.settings-block-head .badge');
    if (badgeHost) {
      badgeHost.className = `badge badge-${preset === 'custom' ? 'amber' : 'violet'}`;
      badgeHost.innerHTML = `${icon(preset === 'custom' ? 'sliders-horizontal' : 'sparkles')}<span>${preset === 'custom' ? 'Custom' : `${PRESET_COPY[preset].label} preset`}</span>`;
      refreshIcons(badgeHost);
    }
    const changed = dirty();
    const saveBtn = $('#set-save', content);
    if (saveBtn && !s.saving) {
      saveBtn.disabled = !changed;
      saveBtn.innerHTML = `${icon('check')}<span>${changed ? 'Apply changes' : 'Saved'}</span>`;
      refreshIcons(saveBtn);
    }
    let revert = $('#set-revert', content);
    if (changed && !revert && saveBtn) {
      revert = document.createElement('button');
      revert.type = 'button'; revert.className = 'btn btn-ghost'; revert.id = 'set-revert'; revert.textContent = 'Discard';
      saveBtn.insertAdjacentElement('afterend', revert);
    } else if (!changed && revert) revert.remove();
  }

  function bind() {
    const nameInput = $('#set-name', content);
    nameInput?.addEventListener('input', () => { s.name = nameInput.value; updateMeter(); });

    $$('.preset-card', content).forEach((btn) => btn.addEventListener('click', () => {
      const presets = ctx.state.profile?.presets || {};
      const p = presets[btn.dataset.preset];
      if (!p) return;
      s.threshold = p.threshold; s.soft = p.soft_threshold;
      const thr = $('#set-thr', content); const soft = $('#set-soft', content);
      if (thr) thr.value = String(s.threshold);
      if (soft) { soft.max = (s.threshold - 0.03).toFixed(2); soft.value = String(s.soft); }
      updateMeter();
    }));

    $('#set-thr', content)?.addEventListener('input', (ev) => {
      s.threshold = Math.round(Number(ev.target.value) * 100) / 100;
      if (s.soft > s.threshold - 0.03) s.soft = Math.max(0.10, Math.round((s.threshold - 0.03) * 100) / 100);
      const soft = $('#set-soft', content);
      if (soft) { soft.max = Math.max(0.10, s.threshold - 0.03).toFixed(2); soft.value = String(s.soft); }
      updateMeter();
    });
    $('#set-soft', content)?.addEventListener('input', (ev) => {
      s.soft = Math.min(Number(ev.target.value), s.threshold - 0.03);
      updateMeter();
    });
    $('#set-revert', content)?.addEventListener('click', () => { render(); toast('Changes discarded.', 'info'); });

    $('#set-save', content)?.addEventListener('click', async () => {
      if (s.saving || !dirty()) return;
      const name = s.name.trim() || 'Me';
      if (name === (ctx.state.profile?.name || 'Me') && Math.abs(s.threshold - ctx.state.profile.threshold) < 0.0005 && Math.abs(s.soft - ctx.state.profile.soft_threshold) < 0.0005) return;
      s.saving = true;
      const btn = $('#set-save', content);
      setButtonLoading(btn, true, 'Saving…');
      try {
        const prof = await api('/api/profile', { method: 'PATCH', body: { name, threshold: s.threshold, soft_threshold: s.soft } });
        if (disposed) return;
        ctx.state.profile = prof;
        window.dispatchEvent(new CustomEvent('fv:profile-updated', { detail: { profile: prof } }));
        await ctx.refreshCore().catch(() => {});
        if (disposed) return;
        s.saving = false;
        s.name = prof.name; s.threshold = prof.threshold; s.soft = prof.soft_threshold;
        toast('Matching settings saved. Your photo labels updated instantly.', 'success', 'Settings applied');
        render();
      } catch (err) {
        s.saving = false;
        toast(err.message || 'Could not save settings.', 'error');
        if (document.body.contains(btn)) setButtonLoading(btn, false);
        updateMeter();
      }
    });

    $('#set-reset', content)?.addEventListener('click', async () => {
      if (s.resetting) return;
      const ok = await confirmDialog({
        title: 'Reset your face profile?', tone: 'danger', iconName: 'trash-2', confirmLabel: 'Reset face profile',
        requireCheck: 'I understand my face samples and face signature will be removed from this device.',
        message: 'All face samples will be deleted and photos will stop being matched until you scan your face again. Indexed photos and other people are kept.',
      });
      if (!ok) return;
      s.resetting = true;
      const btn = $('#set-reset', content);
      setButtonLoading(btn, true, 'Resetting…');
      try {
        const prof = await api('/api/profile', { method: 'DELETE' });
        if (disposed) return;
        ctx.state.profile = prof;
        window.dispatchEvent(new CustomEvent('fv:profile-updated', { detail: { profile: prof } }));
        await ctx.refreshAfterMutation();
        if (disposed) return;
        toast('Face profile reset. Scan again whenever you are ready.', 'success', 'Profile cleared');
        render();
      } catch (err) {
        s.resetting = false;
        toast(err.message || 'Could not reset your profile.', 'error');
        if (document.body.contains(btn)) setButtonLoading(btn, false);
      }
    });

    $('#set-logout', content)?.addEventListener('click', async () => {
      try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* noop */ }
      location.reload();
    });

    $$('[data-open-dir]', content).forEach((btn) => btn.addEventListener('click', async () => {
      const target = btn.dataset.openDir === 'data' ? (info.data_dir || dash.data_dir) : (info.export_dir || dash.export_dir);
      if (!target) return;
      try { await api('/api/system/open', { method: 'POST', body: { path: target } }); }
      catch (err) { toast(err.message || 'Could not open that folder.', 'warning'); }
    }));
  }

  render();
  ctx.state.pageCleanup = () => { disposed = true; };
}
