// Face Scan page: multi-person enrollment, live camera capture, face picker and live matches.
import { api, qs } from './api.js';
import {
  $, $$, esc, icon, refreshIcons, toast, promptDialog, confirmDialog, photoCard, emptyState, setButtonLoading,
  openModal, personAvatar,
} from './ui.js';

export class CameraController {
  constructor(video, canvas, stage) {
    this.video = video;
    this.canvas = canvas;
    this.stage = stage;
    this.stream = null;
    this.facing = 'user';
  }

  get active() {
    return Boolean(this.stream && this.stream.active);
  }

  async start(facing = this.facing) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Live camera needs HTTPS or localhost. Upload a selfie instead — it works everywhere.');
    }
    this.stop();
    this.facing = facing;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 960 } },
      });
    } catch (err) {
      const name = err?.name || '';
      if (name === 'OverconstrainedError' || name === 'NotFoundError' || name === 'TypeError') {
        try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true }); }
        catch (err2) { throw new Error(this._message(err2)); }
      } else {
        throw new Error(this._message(err));
      }
    }
    this.stream = stream;
    this.video.srcObject = stream;
    this.video.classList.toggle('is-mirrored', this.facing === 'user');
    this.stage?.classList.toggle('mirror', this.facing === 'user');
    try { await this.video.play(); } catch { /* autoplay may still resolve after metadata */ }
    if (!this.video.videoWidth) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; this.video.removeEventListener('loadedmetadata', finish); resolve(); };
        this.video.addEventListener('loadedmetadata', finish);
        setTimeout(finish, 4000);
      });
    }
  }

  stop() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) { try { track.stop(); } catch { /* noop */ } }
      this.stream = null;
    }
    try { this.video.pause(); } catch { /* noop */ }
    try { this.video.srcObject = null; } catch { /* noop */ }
    this.stage?.classList.remove('mirror');
  }

  async capture() {
    const v = this.video;
    const w = v.videoWidth || 0;
    const h = v.videoHeight || 0;
    if (!w || !h) throw new Error('The camera is still warming up. Give it a second and try again.');
    const maxSide = 1280;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    this.canvas.width = Math.max(1, Math.round(w * scale));
    this.canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = this.canvas.getContext('2d');
    ctx.drawImage(v, 0, 0, this.canvas.width, this.canvas.height);
    return await new Promise((resolve, reject) => {
      this.canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Could not capture the frame. Try again.')), 'image/jpeg', 0.9);
    });
  }

  _message(err) {
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
      return 'Camera access was blocked. Allow camera permission in your browser, or upload a selfie instead.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No camera was found on this device. Upload a selfie instead.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'Your camera is being used by another app. Close it and try again, or upload a selfie.';
    }
    return 'Could not start the camera. Upload a selfie instead — it works everywhere.';
  }
}

const TIPS = [
  { icon: 'sun', title: 'Face the light', text: 'A window or soft front light makes a big difference.' },
  { icon: 'user-round', title: 'One person per shot', text: 'A solo photo enrolls instantly. In a group photo, you pick the right face.' },
  { icon: 'glasses', title: 'Keep it clear', text: 'No sunglasses, hats or heavy filters. Look straight ahead.' },
  { icon: 'layers', title: 'Add angles', text: 'Two or three shots from slightly different angles improve accuracy.' },
];

const PRESET_COPY = {
  strict: 'Strict · fewer mistakes. Only clear matches are marked; close calls are flagged as “Maybe”.',
  balanced: 'Balanced · recommended for most libraries. Close calls are flagged as “Maybe”.',
  lenient: 'Lenient · catches more hard angles, with more “Maybe” photos to review.',
};

export function samplesHTML(person) {
  const samples = person.samples || [];
  const placeholders = ['Front', 'Angle 2', 'Angle 3'];
  const parts = samples.map((s, i) => `
    <div class="sample" title="Sample quality ${Math.round(s.quality)}/100">
      <div class="sample-img">
        <img src="${esc(s.thumb_url)}" alt="Face sample ${i + 1}" loading="lazy">
        <span class="sample-q">${Math.round(s.quality)}</span>
        <button type="button" class="sample-x" data-remove-sample="${esc(s.id)}" aria-label="Remove face sample ${i + 1}">${icon('x')}</button>
      </div>
      <span class="sample-label">${i === 0 ? 'Front' : `Angle ${i + 1}`}</span>
    </div>`).join('');
  const empties = samples.length < 3 ? placeholders.slice(samples.length).map((label) => `
    <div class="sample sample-empty">
      <div class="sample-img"><span class="sample-plus">${icon('plus')}</span></div>
      <span class="sample-label">${esc(label)}</span>
    </div>`).join('') : '';
  return parts + empties;
}

function personBarHTML(profile, selectedId) {
  const people = profile.people || [];
  return `<div class="scan-people-bar card">
    <div class="scan-people-head">
      <div><span class="eyebrow">Who are you scanning?</span><span class="muted small">Each person gets their own private face signature.</span></div>
      <span class="scan-people-count">${people.filter((p) => p.enrolled).length} enrolled</span>
    </div>
    <div class="scan-people-chips">
      ${people.map((p) => `<button type="button" class="scan-person-chip ${p.id === selectedId ? 'active' : ''}" data-scan-person="${esc(p.id)}" title="${esc(p.name)}">
        ${personAvatar(p)}
        <span class="scan-person-copy"><strong>${esc(p.name)}${p.is_owner ? ' <em>you</em>' : ''}</strong><span>${p.enrolled ? `${p.sample_count} sample${p.sample_count === 1 ? '' : 's'}` : 'Not scanned yet'}</span></span>
        ${p.enrolled ? `<span class="scan-person-ok">${icon('check')}</span>` : ''}
      </button>`).join('')}
      <button type="button" class="scan-person-chip scan-person-add" data-add-person>${icon('user-plus')}<span>Add person</span></button>
    </div>
  </div>`;
}

function scanPageHTML(profile, person) {
  const name = esc(person.name || 'Me');
  const isOwner = Boolean(person.is_owner);
  const who = isOwner ? 'you' : name;
  return `
  <div id="scan-people">${personBarHTML(profile, person.id)}</div>
  <div class="scan-layout">
    <section class="scan-main">
      <div class="scan-stage" id="scan-stage" aria-label="Face scanner">
        <video id="scan-video" playsinline autoplay muted></video>
        <canvas id="scan-canvas" hidden></canvas>
        <div class="scan-grain"></div>
        <div class="scan-top">
          <span class="scan-chip" id="scan-status"><span class="scan-dot"></span><span id="scan-status-text">Camera off</span></span>
          <span class="scan-chip chip-private">${icon('shield-check')}<span>Stays on this device</span></span>
        </div>
        <div class="scan-frame" aria-hidden="true">
          <span class="corner tl"></span><span class="corner tr"></span><span class="corner bl"></span><span class="corner br"></span>
          <div class="scan-oval"><span class="scan-oval-face">${icon('scan-face')}</span></div>
          <div class="scan-line"></div>
        </div>
        <div class="scan-placeholder" id="scan-placeholder">
          <div class="scan-orb">${icon('scan-face')}</div>
          <h2>Ready when you are</h2>
          <p id="scan-placeholder-text">Scan ${isOwner ? 'your face' : `${name}'s face`} once. We'll find every photo ${isOwner ? "you're" : `${name} is`} in.</p>
          <div class="scan-placeholder-actions">
            <button type="button" class="btn btn-light btn-lg" id="scan-start">${icon('camera')}<span>Start camera</span></button>
            <button type="button" class="btn btn-ghost-light btn-lg" id="scan-upload-btn">${icon('upload')}<span>Upload a photo</span></button>
          </div>
          <span class="scan-privacy-line">${icon('lock')} Live video never leaves this device</span>
        </div>
        <div class="scan-controls" id="scan-controls" hidden>
          <button type="button" class="scan-ctl" id="scan-switch" title="Switch camera" aria-label="Switch camera">${icon('switch-camera')}</button>
          <button type="button" class="shutter-btn" id="scan-capture" aria-label="Capture and find photos">
            <span class="shutter-ring"><span class="shutter-core">${icon('scan-face')}</span></span>
            <span class="shutter-label" id="scan-shutter-label">Capture &amp; find ${isOwner ? 'my' : `${name}'s`} photos</span>
          </button>
          <button type="button" class="scan-ctl" id="scan-stop" title="Stop camera" aria-label="Stop camera">${icon('x')}</button>
        </div>
        <div class="scan-processing" id="scan-processing" hidden>
          <div class="scan-processing-inner">
            <span class="spinner spinner-lg"></span>
            <strong id="scan-processing-title">Looking for the face…</strong>
            <span>Aligning and creating an on-device face signature</span>
          </div>
        </div>
        <div class="scan-error" id="scan-error" role="alert" hidden></div>
        <div class="scan-success-flash" aria-hidden="true"><span>${icon('check')}</span></div>
      </div>
      <input type="file" id="scan-upload" accept="image/jpeg,image/png,image/webp,image/heic,image/heif" hidden>
      <p class="scan-footnote">${icon('info')} Works with a clear solo photo. If the photo has several people, you'll pick the right face. Add 2–3 angles for the best accuracy.</p>
    </section>

    <aside class="scan-side">
      <div class="card profile-card">
        <div class="card-head">
          <div>
            <span class="eyebrow">Face profile</span>
            <h3 class="profile-name"><span id="profile-name">${name}</span><button type="button" class="icon-btn icon-btn-sm" id="profile-edit-name" aria-label="Edit name">${icon('pencil')}</button></h3>
          </div>
          <span class="badge badge-violet" id="profile-badge">${icon('fingerprint')}<span>On-device ID</span></span>
        </div>
        <div class="samples" id="samples">${samplesHTML(person)}</div>
        <p class="muted small" id="sample-hint"></p>
        <div class="divider"></div>
        <div class="sense-head">
          <div><strong>Match sensitivity</strong><span class="muted small" id="sense-sub">How sure before saying “that's ${who}”.</span></div>
        </div>
        <div class="segmented" id="preset-seg" role="group" aria-label="Match sensitivity">
          ${['strict', 'balanced', 'lenient'].map((p) => `<button type="button" data-preset="${p}">${p[0].toUpperCase() + p.slice(1)}</button>`).join('')}
        </div>
        <p class="muted small sense-desc" id="preset-desc"></p>
        <div id="person-danger-slot"></div>
      </div>

      <div class="card tips-card">
        <div class="card-head"><h3>For the best scan</h3><span class="mini-shield">${icon('sparkles')}</span></div>
        <ul class="tip-list">
          ${TIPS.map((t) => `<li><span class="tip-icon">${icon(t.icon)}</span><div><strong>${esc(t.title)}</strong><span>${esc(t.text)}</span></div></li>`).join('')}
        </ul>
      </div>
    </aside>
  </div>
  <section class="scan-results" id="scan-results" aria-live="polite"></section>`;
}

function pickFace(faces, name) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    openModal({
      title: `Which face is ${name}?`, subtitle: 'We found several faces in this photo. Pick the right person.',
      iconName: 'scan-face', size: 'md',
      body: `<div class="face-picker">${faces.map((f) => `<button type="button" class="face-choice" data-face-index="${f.index}">
        <img src="${esc(f.thumb)}" alt="Face ${f.index + 1}">
        <span class="face-choice-q">${Math.round(f.quality)}</span>
        <span class="face-choice-label">Face ${f.index + 1}</span>
      </button>`).join('')}</div>
        <p class="muted small face-picker-hint">${icon('info')} Tip: add a solo photo of ${esc(name)} for the cleanest signature.</p>`,
      footer: '<button class="btn btn-ghost" data-modal-close>Cancel</button>',
      onClose: () => done(null),
      onMount: ({ card, close }) => {
        card.querySelectorAll('[data-face-index]').forEach((btn) => btn.addEventListener('click', () => {
          done(Number(btn.dataset.faceIndex));
          close(undefined);
        }));
      },
    });
  });
}

export async function mountScanPage(root, { onProfileChange, query = {} } = {}) {
  let profile;
  try {
    profile = await api('/api/profile');
  } catch (err) {
    root.innerHTML = emptyState({ iconName: 'cloud-off', title: 'Could not load your face profiles', text: esc(err.message), action: '<button class="btn btn-primary" onclick="location.reload()">Try again</button>' });
    refreshIcons(root);
    return () => {};
  }
  const people = () => profile.people || [];
  const owner = () => people().find((p) => p.is_owner) || people()[0];
  let selectedId = query.person || owner()?.id || 'p_owner';
  if (!people().some((p) => p.id === selectedId)) selectedId = owner()?.id || 'p_owner';
  const selectedPerson = () => people().find((p) => p.id === selectedId) || owner();

  document.body.classList.add('scan-page-active');
  root.innerHTML = scanPageHTML(profile, selectedPerson());
  refreshIcons(root);

  const els = {
    peopleBar: $('#scan-people', root),
    stage: $('#scan-stage', root), video: $('#scan-video', root), canvas: $('#scan-canvas', root),
    placeholder: $('#scan-placeholder', root), placeholderText: $('#scan-placeholder-text', root),
    status: $('#scan-status', root), statusText: $('#scan-status-text', root),
    start: $('#scan-start', root), uploadBtn: $('#scan-upload-btn', root), upload: $('#scan-upload', root),
    controls: $('#scan-controls', root), capture: $('#scan-capture', root), stop: $('#scan-stop', root), switchBtn: $('#scan-switch', root),
    shutterLabel: $('#scan-shutter-label', root),
    processing: $('#scan-processing', root), processingTitle: $('#scan-processing-title', root),
    error: $('#scan-error', root), samples: $('#samples', root), sampleHint: $('#sample-hint', root),
    nameEl: $('#profile-name', root), editName: $('#profile-edit-name', root), seg: $('#preset-seg', root), presetDesc: $('#preset-desc', root),
    profileBadge: $('#profile-badge', root), senseSub: $('#sense-sub', root), dangerSlot: $('#person-danger-slot', root),
    results: $('#scan-results', root),
  };
  const camera = new CameraController(els.video, els.canvas, els.stage);
  let disposed = false;
  let busy = false;
  let starting = false;
  let errorTimer = null;

  function emitProfile() {
    window.dispatchEvent(new CustomEvent('fv:profile-updated', { detail: { profile } }));
    onProfileChange?.(profile);
  }

  function currentPreset() {
    const presets = profile.presets || {};
    for (const [key, val] of Object.entries(presets)) {
      if (Math.abs(val.threshold - profile.threshold) < 0.006) return key;
    }
    return null;
  }

  function updateUrl() {
    const target = selectedId && selectedId !== owner()?.id ? `#/scan?person=${encodeURIComponent(selectedId)}` : '#/scan';
    if (location.hash !== target) history.replaceState(null, '', target);
  }

  function renderPeopleBar() {
    els.peopleBar.innerHTML = personBarHTML(profile, selectedId);
    refreshIcons(els.peopleBar);
    els.peopleBar.classList.toggle('is-busy', busy);
  }

  function updateProfileBits() {
    const person = selectedPerson();
    const isOwner = Boolean(person.is_owner);
    const name = person.name || 'Me';
    els.nameEl.textContent = name;
    els.samples.innerHTML = samplesHTML(person);
    bindSampleEvents();
    const n = (person.samples || []).length;
    els.sampleHint.textContent = n === 0
      ? `No face samples for ${isOwner ? 'you' : name} yet. Start the camera or upload a photo to begin.`
      : n === 1
        ? `One sample is enough to search. Add another angle for noticeably better accuracy.`
        : n === 2 ? 'Nice — one more angle and this profile is dialed in.' : `${n} samples saved. Ready for tough angles and lighting.`;
    const preset = currentPreset();
    $$('button', els.seg).forEach((b) => b.classList.toggle('active', b.dataset.preset === preset));
    els.presetDesc.textContent = preset ? PRESET_COPY[preset] : `Custom threshold · strong match at ${Math.round(profile.threshold * 100)}% similarity. Adjust in Settings.`;
    els.profileBadge.innerHTML = isOwner ? `${icon('fingerprint')}<span>You · on-device</span>` : `${icon('user-round')}<span>Person · on-device</span>`;
    els.senseSub.textContent = `How sure before saying “that's ${isOwner ? 'you' : name}”.`;
    els.placeholderText.textContent = `Scan ${isOwner ? 'your face' : `${name}'s face`} once. We'll find every photo ${isOwner ? "you're" : `${name} is`} in.`;
    els.shutterLabel.textContent = `Capture & find ${isOwner ? 'my' : `${name}'s`} photos`;
    els.dangerSlot.innerHTML = isOwner ? '' : `<button type="button" class="btn btn-ghost btn-sm btn-block person-remove-btn" id="person-delete">${icon('trash-2')}<span>Remove ${esc(name)}</span></button>`;
    $('#person-delete', els.dangerSlot)?.addEventListener('click', deletePerson);
    refreshIcons(els.samples);
    refreshIcons(els.profileBadge);
    refreshIcons(els.dangerSlot);
  }

  function setStatus(state, text) {
    els.status.dataset.state = state;
    els.statusText.textContent = text;
  }

  function showError(msg) {
    els.error.innerHTML = `${icon('circle-alert')}<span>${esc(msg)}</span>`;
    refreshIcons(els.error);
    els.error.hidden = false;
    els.error.classList.remove('show');
    void els.error.offsetWidth;
    els.error.classList.add('show');
    clearTimeout(errorTimer);
    errorTimer = setTimeout(() => { els.error.hidden = true; }, 7500);
  }

  function hideError() { els.error.hidden = true; }

  function setBusy(value, title = 'Looking for the face…') {
    busy = value;
    els.stage.classList.toggle('is-processing', value);
    els.processing.hidden = !value;
    els.processingTitle.textContent = title;
    els.capture.disabled = value;
    els.uploadBtn.disabled = value;
    els.upload.disabled = value;
    els.switchBtn.disabled = value;
    els.start.disabled = value || starting;
    els.peopleBar.classList.toggle('is-busy', value);
  }

  function enterLiveUI() {
    els.stage.classList.add('is-live');
    els.placeholder.hidden = true;
    els.controls.hidden = false;
    setStatus('live', 'Camera live');
    hideError();
  }

  function enterOffUI(message = null) {
    els.stage.classList.remove('is-live');
    els.placeholder.hidden = false;
    els.controls.hidden = true;
    setStatus('off', 'Camera off');
    if (message) els.placeholderText.textContent = message;
    starting = false;
    els.start.disabled = false;
    const label = els.start.querySelector('span');
    if (label) label.textContent = 'Start camera';
  }

  async function startCamera(facing = 'user') {
    if (starting || busy) return;
    starting = true;
    els.start.disabled = true;
    const label = els.start.querySelector('span');
    if (label) label.textContent = 'Starting camera…';
    setStatus('starting', 'Opening camera…');
    hideError();
    try {
      await camera.start(facing);
      if (disposed) { camera.stop(); return; }
      starting = false;
      enterLiveUI();
    } catch (err) {
      if (disposed) return;
      camera.stop();
      enterOffUI('Start the camera for a live scan, or upload a photo — both work.');
      setStatus('error', 'Camera unavailable');
      showError(err.message || 'Could not start the camera. Upload a photo instead.');
      toast(err.message || 'Could not start the camera.', 'warning', 'Camera unavailable');
    } finally {
      starting = false;
      if (!disposed) els.start.disabled = false;
    }
  }

  function stopCamera() {
    camera.stop();
    if (!disposed) enterOffUI();
  }

  async function refreshProfile() {
    profile = await api('/api/profile');
    if (!people().some((p) => p.id === selectedId)) selectedId = owner()?.id || 'p_owner';
  }

  function selectPerson(id) {
    if (busy || id === selectedId) return;
    selectedId = id;
    updateUrl();
    renderPeopleBar();
    updateProfileBits();
    hideError();
    loadResults();
  }

  async function addPerson() {
    if (busy) return;
    const name = await promptDialog({
      title: 'Add a person', label: 'Their name', placeholder: 'e.g. Mom, Alex, Priya',
      confirmLabel: 'Add person', maxLength: 40, iconName: 'user-plus',
    });
    if (name === null) return;
    if (!name.trim()) { toast('Enter a name for this person.', 'warning'); return; }
    try {
      const person = await api('/api/people', { method: 'POST', body: { name: name.trim() } });
      await refreshProfile();
      selectedId = person.id;
      updateUrl();
      renderPeopleBar();
      updateProfileBits();
      emitProfile();
      toast(`Now scan ${person.name}'s face to start finding them.`, 'success', 'Person added');
      await loadResults();
    } catch (err) { toast(err.message || 'Could not add that person.', 'error'); }
  }

  async function renamePerson() {
    const person = selectedPerson();
    const name = await promptDialog({
      title: `Rename ${person.is_owner ? 'yourself' : person.name}`, label: 'Display name', value: person.name || '',
      placeholder: 'e.g. Alex', confirmLabel: 'Save name', maxLength: 40,
    });
    if (name === null) return;
    if (!name.trim()) { toast('A person needs a name.', 'warning'); return; }
    try {
      await api(`/api/people/${encodeURIComponent(person.id)}`, { method: 'PATCH', body: { name: name.trim() } });
      await refreshProfile();
      renderPeopleBar();
      updateProfileBits();
      emitProfile();
      toast('Name updated.', 'success');
    } catch (err) { toast(err.message || 'Could not rename this person.', 'error'); }
  }

  async function deletePerson() {
    const person = selectedPerson();
    if (person.is_owner) return;
    const ok = await confirmDialog({
      title: `Remove ${person.name}?`, tone: 'danger', iconName: 'trash-2', confirmLabel: `Remove ${person.name}`,
      requireCheck: 'I understand their face samples will be deleted from this device. Photos and other people are kept.',
      message: 'Their face signature is removed and photos stop being matched to them. You can add them again anytime.',
    });
    if (!ok) return;
    try {
      await api(`/api/people/${encodeURIComponent(person.id)}`, { method: 'DELETE' });
      await refreshProfile();
      selectedId = owner()?.id || 'p_owner';
      updateUrl();
      renderPeopleBar();
      updateProfileBits();
      emitProfile();
      toast(`${person.name} was removed.`, 'success');
      await loadResults();
    } catch (err) { toast(err.message || 'Could not remove this person.', 'error'); }
  }

  async function enrollBlob(blob, filename, faceIndex = null) {
    const person = selectedPerson();
    const fd = new FormData();
    fd.append('file', blob, filename || 'face-scan.jpg');
    if (faceIndex !== null && faceIndex !== undefined) fd.append('face_index', String(faceIndex));
    return api(`/api/people/${encodeURIComponent(person.id)}/samples`, { method: 'POST', form: fd });
  }

  async function handleImage(blob, filename, { processingTitle = null } = {}) {
    if (busy) return;
    if (!blob) { toast('No image was selected.', 'error'); return; }
    if (blob.size > 25 * 1024 * 1024) { showError('That image is larger than 25 MB. Pick a smaller photo.'); return; }
    const person = selectedPerson();
    const first = (person.samples || []).length === 0;
    hideError();
    setBusy(true, processingTitle || `Looking for ${person.is_owner ? 'your' : `${person.name}'s`} face…`);
    try {
      let res;
      try {
        res = await enrollBlob(blob, filename, null);
      } catch (err) {
        if (err?.status === 422 && err.data?.code === 'MultipleFacesError' && Array.isArray(err.data.faces) && err.data.faces.length) {
          setBusy(false);
          const idx = await pickFace(err.data.faces, person.name);
          if (idx === null) return;
          setBusy(true, `Enrolling ${person.is_owner ? 'you' : person.name}…`);
          res = await enrollBlob(blob, filename, idx);
        } else {
          throw err;
        }
      }
      if (disposed) return;
      profile = res.profile;
      selectedId = person.id;
      updateProfileBits();
      renderPeopleBar();
      emitProfile();
      const q = Math.round(res.sample.quality);
      const grade = q >= 85 ? 'Excellent' : q >= 70 ? 'Good' : 'Added';
      let msg = `${grade} sample · quality ${q}/100`;
      if (res.sample.warnings?.length) msg += ` · ${res.sample.warnings[0]}`;
      toast(msg, res.note ? 'info' : 'success', first ? (person.is_owner ? "You're enrolled!" : `${person.name} is enrolled!`) : 'Face sample added');
      if (res.note) toast(res.note, 'info', 'Tip');
      els.stage.classList.remove('flash-ok');
      void els.stage.offsetWidth;
      els.stage.classList.add('flash-ok');
      await loadResults();
      if (first) setTimeout(() => els.results.scrollIntoView({ behavior: 'smooth', block: 'start' }), 320);
    } catch (err) {
      if (disposed) return;
      showError(err.message || 'Could not add that photo. Try again.');
      toast(err.message || 'Could not add that photo.', 'error', "Couldn't enroll that shot");
    } finally {
      if (!disposed) setBusy(false);
    }
  }

  async function captureAndFind() {
    if (busy) return;
    try {
      const blob = await camera.capture();
      await handleImage(blob, `scan-${Date.now()}.jpg`);
    } catch (err) {
      showError(err.message || 'Could not capture the frame.');
    }
  }

  function bindSampleEvents() {
    $$('[data-remove-sample]', els.samples).forEach((btn) => {
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const sid = btn.dataset.removeSample;
        const person = selectedPerson();
        const last = (person.samples || []).length <= 1;
        const ok = await confirmDialog({
          title: last ? `Remove ${person.is_owner ? 'your' : `${person.name}'s`} only face sample?` : 'Remove this face sample?',
          message: last ? 'Without any samples, matching pauses for this person until you scan again.' : 'The remaining samples will still be used to find their photos.',
          confirmLabel: last ? 'Remove sample' : 'Remove', tone: 'danger', iconName: 'trash-2',
        });
        if (!ok) return;
        try {
          const res = await api(`/api/people/${encodeURIComponent(person.id)}/samples/${encodeURIComponent(sid)}`, { method: 'DELETE' });
          profile = res.profile;
          updateProfileBits();
          renderPeopleBar();
          emitProfile();
          toast(last ? 'Face profile cleared. Scan again whenever you are ready.' : 'Sample removed.', 'success');
          await loadResults();
        } catch (err) { toast(err.message, 'error'); }
      });
    });
  }

  function resultsIntroHTML() {
    const person = selectedPerson();
    const isOwner = Boolean(person.is_owner);
    return `<div class="result-intro card">
      <div class="result-intro-art">${icon('scan-face')}</div>
      <div><h3>${isOwner ? 'Your' : `${esc(person.name)}'s`} photos will appear here</h3><p>Add one clear photo above and FaceVault will search every indexed photo for ${isOwner ? 'you' : esc(person.name)} — on this device.</p></div>
    </div>`;
  }

  function renderResults(data) {
    const person = selectedPerson();
    const isOwner = Boolean(person.is_owner);
    const name = esc(person.name);
    const who = isOwner ? 'you' : name;
    const c = data.counts || {};
    const strong = c.with_me || 0;
    const possible = c.possible || 0;
    const total = c.all || 0;
    if (!data.view_enrolled) { els.results.innerHTML = resultsIntroHTML(); refreshIcons(els.results); return; }
    if (total === 0) {
      els.results.innerHTML = `<div class="result-empty card">
        <div class="result-empty-icon">${icon('folder-search')}</div>
        <div class="result-empty-copy">
          <h3>${isOwner ? 'Your' : `${name}'s`} face is ready. Now let's find the photos.</h3>
          <p>Your library is empty right now. Connect photos from OneDrive, iCloud, Google Drive, this PC, or any cloud — then run a scan. Matches show up here automatically.</p>
        </div>
        <div class="result-empty-actions">
          <a class="btn btn-ghost" href="#/storage">${icon('cloud')}<span>Add photo sources</span></a>
          <button type="button" class="btn btn-primary" data-scan-library>${icon('scan-search')}<span>Scan library</span></button>
        </div>
      </div>`;
      refreshIcons(els.results);
      bindResultActions();
      return;
    }
    const items = data.items || [];
    const strongWord = `${strong} photo${strong === 1 ? '' : 's'}`;
    const personParam = `person=${encodeURIComponent(person.id)}`;
    let banner;
    if (strong > 0) {
      banner = `<div class="match-banner has-matches">
        <div class="match-banner-icon">${icon('party-popper')}</div>
        <div class="match-banner-copy">
          <span class="eyebrow">Search complete · on-device</span>
          <h3>We found <em>${strongWord}</em> of ${who}.</h3>
          <p>${possible > 0 ? `${possible} more could be ${who} — flagged as “Maybe” so you can review.` : `Every match below is a strong, confident hit. ${total} photos scanned in total.`}</p>
        </div>
        <div class="match-banner-actions">
          <a class="btn btn-light" href="#/my-photos?${personParam}">${icon('images')}<span>Open ${isOwner ? 'My Photos' : `${name}'s photos`}</span>${icon('arrow-right')}</a>
          ${possible > 0 ? `<a class="btn btn-ghost-light" href="#/my-photos?${personParam}&filter=possible">${icon('circle-help')}<span>Review ${possible} maybe</span></a>` : ''}
        </div>
      </div>`;
    } else {
      banner = `<div class="match-banner no-matches">
        <div class="match-banner-icon">${icon('scan-search')}</div>
        <div class="match-banner-copy">
          <span class="eyebrow">Search complete · on-device</span>
          <h3>No clear matches for ${who} yet.</h3>
          <p>${total} photos scanned${possible > 0 ? ` · ${possible} possible match${possible === 1 ? '' : 'es'} to review` : ''}. Try adding another angle, switching to Lenient sensitivity, or make sure your photos are indexed.</p>
        </div>
        <div class="match-banner-actions">
          ${possible > 0 ? `<a class="btn btn-light" href="#/my-photos?${personParam}&filter=possible">${icon('circle-help')}<span>Review maybe matches</span></a>` : `<a class="btn btn-light" href="#/library?${personParam}">${icon('library')}<span>Browse library</span></a>`}
        </div>
      </div>`;
    }
    const grid = items.length ? `<div class="photo-grid scan-grid">${items.map((p) => photoCard(p, { viewPerson: data.view_person || person })).join('')}</div>` : '';
    els.results.innerHTML = banner + grid;
    refreshIcons(els.results);
    $$('.photo-card', els.results).forEach((card, idx) => {
      card.addEventListener('click', () => {
        document.dispatchEvent(new CustomEvent('fv:open-lightbox', { detail: { items, index: idx } }));
      });
    });
  }

  function bindResultActions() {
    const btn = $('[data-scan-library]', els.results);
    if (btn) btn.addEventListener('click', async () => {
      setButtonLoading(btn, true, 'Starting scan…');
      try {
        await api('/api/index/start', { method: 'POST', body: {} });
        toast('Scanning your library. Matches will appear here as soon as it finishes.', 'info', 'Scan started');
        window.dispatchEvent(new CustomEvent('fv:index-started'));
      } catch (err) {
        toast(err.message, 'error');
        setButtonLoading(btn, false);
      }
    });
  }

  async function loadResults() {
    const person = selectedPerson();
    if (!person.enrolled) {
      renderResults({ view_enrolled: false, counts: { all: 0 }, items: [], view_person: person });
      return;
    }
    try {
      const data = await api(`/api/photos${qs({ filter: 'with_me', sort: 'confidence', page_size: 12, person_id: person.id })}`);
      if (disposed) return;
      renderResults(data);
    } catch (err) {
      if (disposed) return;
      els.results.innerHTML = emptyState({ iconName: 'circle-alert', title: 'Could not load matches', text: esc(err.message) });
      refreshIcons(els.results);
    }
  }

  // Events
  els.peopleBar.addEventListener('click', (ev) => {
    const chip = ev.target.closest('[data-scan-person]');
    if (chip) { selectPerson(chip.dataset.scanPerson); return; }
    if (ev.target.closest('[data-add-person]')) addPerson();
  });
  els.start.addEventListener('click', () => startCamera('user'));
  els.stop.addEventListener('click', stopCamera);
  els.capture.addEventListener('click', captureAndFind);
  els.switchBtn.addEventListener('click', async () => {
    if (busy || starting) return;
    const prev = camera.facing;
    const next = prev === 'user' ? 'environment' : 'user';
    setStatus('starting', 'Switching camera…');
    try {
      await camera.start(next);
      if (!disposed) enterLiveUI();
    } catch (err) {
      try { await camera.start(prev); if (!disposed) enterLiveUI(); } catch { if (!disposed) { camera.stop(); enterOffUI(); } }
      if (!disposed) toast('Could not switch camera. Make sure the other camera is available and allowed.', 'warning');
    }
  });
  els.uploadBtn.addEventListener('click', () => els.upload.click());
  els.upload.addEventListener('change', async () => {
    const file = els.upload.files && els.upload.files[0];
    els.upload.value = '';
    if (file) await handleImage(file, file.name, { processingTitle: 'Checking the photo…' });
  });
  els.editName.addEventListener('click', renamePerson);
  els.seg.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-preset]');
    if (!btn || btn.classList.contains('active') || busy) return;
    try {
      profile = await api('/api/profile', { method: 'PATCH', body: { preset: btn.dataset.preset } });
      updateProfileBits();
      emitProfile();
      toast(`Sensitivity set to ${btn.dataset.preset}.`, 'success');
      await loadResults();
    } catch (err) { toast(err.message, 'error'); }
  });
  els.video.addEventListener('click', () => { /* reserved for tap-to-focus style feedback */ });

  function onIndexFinished() { if (!disposed) loadResults(); }
  function onPhotosChanged() { if (!disposed) loadResults(); }
  window.addEventListener('fv:index-finished', onIndexFinished);
  window.addEventListener('fv:photos-changed', onPhotosChanged);

  updateProfileBits();
  renderPeopleBar();
  if (profile.any_enrolled) await loadResults(); else renderResults({ view_enrolled: false, counts: { all: 0 }, items: [], view_person: selectedPerson() });
  if (query.add === '1' || query.add === 'true') setTimeout(() => { if (!disposed) addPerson(); }, 420);

  return () => {
    disposed = true;
    clearTimeout(errorTimer);
    camera.stop();
    window.removeEventListener('fv:index-finished', onIndexFinished);
    window.removeEventListener('fv:photos-changed', onPhotosChanged);
    document.body.classList.remove('scan-page-active');
  };
}
