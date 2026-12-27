// UI utilities: escaping, formatting, toasts, modals, confirm dialogs.
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function icon(name, cls = '') {
  return `<i data-lucide="${name}"${cls ? ` class="${cls}"` : ''}></i>`;
}

export function refreshIcons(root = document) {
  try { window.lucide?.createIcons(); } catch (err) { console.warn('icons', err); }
}

export function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(v >= 10 ? 1 : 2)} ${units[i]}`;
}

export function fmtDate(ts, opts) {
  if (!ts) return '—';
  const d = new Date(Number(ts) * 1000);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, opts || { month: 'short', day: 'numeric', year: 'numeric' });
}

export function fmtDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts) * 1000);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function timeAgo(ts) {
  if (!ts) return 'never';
  const sec = Math.max(0, Date.now() / 1000 - Number(ts));
  if (sec < 45) return 'just now';
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)} hr ago`;
  if (sec < 86400 * 7) return `${Math.round(sec / 86400)} day${Math.round(sec / 86400) > 1 ? 's' : ''} ago`;
  return fmtDate(ts);
}

export function scorePct(score) {
  if (score === null || score === undefined) return null;
  return Math.max(0, Math.min(100, Math.round(Number(score) * 100)));
}

export function classInfo(cls) {
  switch (cls) {
    case 'with_me': return { label: 'With you', tone: 'mint', icon: 'user-check' };
    case 'with_person': return { label: 'With person', tone: 'mint', icon: 'user-check' };
    case 'possible': return { label: 'Maybe you', tone: 'amber', icon: 'circle-help' };
    case 'possible_person': return { label: 'Maybe', tone: 'amber', icon: 'circle-help' };
    case 'without_me': return { label: 'Not you', tone: 'slate', icon: 'user-x' };
    case 'without_person': return { label: 'Not them', tone: 'slate', icon: 'user-x' };
    case 'no_face': return { label: 'No face', tone: 'slate', icon: 'image-off' };
    case 'unmatched': return { label: 'Not scanned', tone: 'slate', icon: 'scan-face' };
    default: return { label: 'Not scanned', tone: 'slate', icon: 'scan-face' };
  }
}

export function personInitial(name) {
  const s = String(name || '?').trim();
  return (s ? s[0] : '?').toUpperCase();
}

export function personAvatar(person, cls = '') {
  const name = person?.name || person?.display_name || 'Person';
  const color = person?.color || '#534CF5';
  if (person?.cover_url) {
    return `<span class="person-avatar ${cls}" style="--person-color:${esc(color)}"><img src="${esc(person.cover_url)}" alt="" loading="lazy"></span>`;
  }
  return `<span class="person-avatar person-avatar-initial ${cls}" style="--person-color:${esc(color)}">${esc(personInitial(name))}</span>`;
}

export function personName(person) {
  if (!person) return 'Person';
  return person.is_owner ? 'you' : (person.name || person.display_name || 'Person');
}

export function photoPeopleChips(photo, limit = 3) {
  const strong = (photo?.people || []).filter((p) => p.classification === 'with_person');
  if (!strong.length) return '';
  const shown = strong.slice(0, limit);
  const more = strong.length - shown.length;
  return `<span class="photo-people">${shown.map((p) => `<span class="photo-person" style="--person-color:${esc(p.color || '#534CF5')}"><i></i>${esc(p.is_owner ? 'You' : p.name)}</span>`).join('')}${more > 0 ? `<span class="photo-person photo-person-more">+${more}</span>` : ''}</span>`;
}

export function providerInfo(provider) {
  const map = {
    onedrive: { label: 'OneDrive', icon: 'cloud', tone: 'sky' },
    icloud: { label: 'iCloud', icon: 'cloud-sun', tone: 'sky' },
    google_drive: { label: 'Google Drive', icon: 'triangle', tone: 'amber' },
    dropbox: { label: 'Dropbox', icon: 'box', tone: 'blue' },
    rclone: { label: 'Cloud (rclone)', icon: 'cloud-cog', tone: 'violet' },
    local: { label: 'This PC', icon: 'hard-drive', tone: 'slate' },
    // Additional rclone-supported providers mapped by their rclone prefix
    s3: { label: 'S3 Cloud', icon: 'cloud', tone: 'indigo' },
    b2: { label: 'B2 Cloud', icon: 'cloud', tone: 'indigo' },
    gcs: { label: 'Google Cloud', icon: 'cloud', tone: 'indigo' },
    azureblob: { label: 'Azure Blob', icon: 'cloud', tone: 'indigo' },
    swift: { label: 'Swift', icon: 'cloud', tone: 'indigo' },
    mega: { label: 'Mega', icon: 'cloud', tone: 'indigo' },
    pcloud: { label: 'pCloud', icon: 'cloud', tone: 'indigo' },
    jottacloud: { label: 'JottaCloud', icon: 'cloud', tone: 'indigo' },
    koofr: { label: 'Koofr', icon: 'cloud', tone: 'indigo' },
    opendrive: { label: 'OpenDrive', icon: 'cloud', tone: 'indigo' },
    box: { label: 'Box', icon: 'cloud', tone: 'indigo' },
  };
  return map[provider] || map.local;
}

export function scoreRing(score, tone = 'mint', label = null) {
  const pct = scorePct(score);
  if (pct === null) {
    return `<span class="score-ring score-ring-empty" aria-label="No score"><span>—</span></span>`;
  }
  return `<span class="score-ring tone-${tone}" style="--pct:${pct}" aria-label="Match strength ${pct}%"><span>${label ?? `${pct}%`}</span></span>`;
}

// ------------------------------------------------------------------ toasts
export function toast(message, type = 'success', title = null) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const icons = { success: 'circle-check', error: 'circle-alert', info: 'info', warning: 'triangle-alert' };
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const heading = title || ({ success: 'Done', error: 'Something went wrong', info: 'Heads up', warning: 'Note' }[type] || '');
  el.innerHTML = `<span class="toast-icon">${icon(icons[type] || 'info')}</span>
    <div class="toast-body"><div class="toast-title">${esc(heading)}</div><div class="toast-msg">${esc(message)}</div></div>
    <button class="toast-close" aria-label="Dismiss">${icon('x')}</button>`;
  root.appendChild(el);
  refreshIcons(el);
  const remove = () => {
    if (!el.isConnected) return;
    el.classList.add('toast-out');
    setTimeout(() => el.remove(), 220);
  };
  el.querySelector('.toast-close').addEventListener('click', remove);
  setTimeout(remove, type === 'error' ? 6500 : 4200);
}

// ------------------------------------------------------------------ modals
let modalState = null;

export function isModalOpen() { return Boolean(modalState); }

export function openModal({ title = '', subtitle = '', body = '', footer = '', size = 'md', iconName = null, tone = '', closable = true, onMount = null, onClose = null, className = '' }) {
  if (modalState) modalState.close(undefined, true);
  const root = document.getElementById('modal-root');
  const id = 'modal-title';
  const head = (title || subtitle) ? `
    <header class="modal-head">
      ${iconName ? `<div class="modal-icon tone-${tone || 'indigo'}">${icon(iconName)}</div>` : ''}
      <div class="modal-heading">
        ${title ? `<h2 id="${id}" class="modal-title">${esc(title)}</h2>` : ''}
        ${subtitle ? `<p class="modal-sub">${esc(subtitle)}</p>` : ''}
      </div>
      ${closable ? `<button class="icon-btn modal-x" data-modal-close aria-label="Close">${icon('x')}</button>` : ''}
    </header>` : '';
  root.innerHTML = `
    <div class="modal-backdrop" data-modal-backdrop>
      <section class="modal-card modal-${size} ${tone ? `tone-${tone}` : ''} ${className}" role="dialog" aria-modal="true" ${title ? `aria-labelledby="${id}"` : ''} tabindex="-1">
        ${head}
        <div class="modal-body">${body}</div>
        ${footer ? `<footer class="modal-foot">${footer}</footer>` : ''}
      </section>
    </div>`;
  const backdrop = root.querySelector('[data-modal-backdrop]');
  const card = root.querySelector('.modal-card');
  document.body.classList.add('modal-open');
  refreshIcons(root);
  let closed = false;

  const onKey = (ev) => {
    if (!modalState || modalState.backdrop !== backdrop) return;
    if (ev.key === 'Escape' && closable) { ev.preventDefault(); modalState.close(undefined); }
    if (ev.key === 'Tab') {
      const focusables = $$('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', card)
        .filter((el) => el.offsetParent !== null);
      if (!focusables.length) { ev.preventDefault(); card.focus(); return; }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (ev.shiftKey && (document.activeElement === first || document.activeElement === card)) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
    }
  };

  const close = (result, silent = false) => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    backdrop.classList.remove('show');
    modalState = null;
    document.body.classList.remove('modal-open');
    setTimeout(() => { if (root.firstElementChild === backdrop) root.innerHTML = ''; }, 180);
    if (!silent) onClose?.(result);
    else onClose?.(undefined);
  };
  modalState = { close, backdrop, card };
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('mousedown', (ev) => {
    if (ev.target === backdrop && closable) close(undefined);
  });
  root.querySelectorAll('[data-modal-close]').forEach((btn) => btn.addEventListener('click', () => close(undefined)));
  requestAnimationFrame(() => {
    backdrop.classList.add('show');
    const auto = card.querySelector('[data-autofocus]') || card.querySelector('input:not([type=hidden]), textarea, select') || card.querySelector('.modal-foot .btn-primary, .modal-foot .btn-danger') || card;
    try { auto.focus({ preventScroll: true }); } catch { /* noop */ }
  });
  if (onMount) onMount({ card, close, root });
  return { card, close };
}

export function closeModal() {
  if (modalState) modalState.close(undefined);
}

export function confirmDialog({ title, message = '', confirmLabel = 'Confirm', cancelLabel = 'Cancel', tone = 'primary', iconName = 'circle-help', details = '', requireCheck = null }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    const footer = `
      <button class="btn btn-ghost" data-confirm-cancel>${esc(cancelLabel)}</button>
      <button class="btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}" data-confirm-ok data-autofocus>${esc(confirmLabel)}</button>`;
    const body = `
      <div class="confirm-message">${message}</div>
      ${details ? `<div class="confirm-details">${details}</div>` : ''}
      ${requireCheck ? `<label class="check-row confirm-check"><input type="checkbox" data-confirm-check><span>${esc(requireCheck)}</span></label>` : ''}`;
    openModal({
      title, body, footer, size: 'sm', iconName, tone: tone === 'danger' ? 'red' : 'indigo', onClose: () => done(false),
      onMount: ({ card, close }) => {
        const ok = card.querySelector('[data-confirm-ok]');
        const check = card.querySelector('[data-confirm-check]');
        if (check) {
          ok.disabled = true;
          check.addEventListener('change', () => { ok.disabled = !check.checked; });
        }
        ok.addEventListener('click', () => { done(true); close(undefined); });
        card.querySelector('[data-confirm-cancel]').addEventListener('click', () => close(undefined));
      },
    });
  });
}

export function promptDialog({ title, label, value = '', placeholder = '', confirmLabel = 'Save', maxLength = 40, iconName = 'pencil' }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    const body = `<label class="field"><span class="field-label">${esc(label)}</span>
      <input class="input" data-prompt-input value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="${maxLength}" autocomplete="off" data-autofocus></label>`;
    const footer = `<button class="btn btn-ghost" data-prompt-cancel>Cancel</button><button class="btn btn-primary" data-prompt-ok>${esc(confirmLabel)}</button>`;
    openModal({
      title, body, footer, size: 'sm', iconName, onClose: () => done(null),
      onMount: ({ card, close }) => {
        const input = card.querySelector('[data-prompt-input]');
        const submit = () => { done(input.value.trim()); close(undefined); };
        card.querySelector('[data-prompt-ok]').addEventListener('click', submit);
        card.querySelector('[data-prompt-cancel]').addEventListener('click', () => close(undefined));
        input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } });
        setTimeout(() => { try { input.focus(); input.select(); } catch { /* noop */ } }, 60);
      },
    });
  });
}

export function debounce(fn, ms = 250) {
  let t = null;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function emptyState({ iconName = 'image', title, text = '', action = '' }) {
  return `<div class="empty-state"><div class="empty-icon">${icon(iconName)}</div>
    <h3>${esc(title)}</h3>${text ? `<p>${text}</p>` : ''}${action ? `<div class="empty-action">${action}</div>` : ''}</div>`;
}

export function skeletonGrid(count = 8) {
  return `<div class="photo-grid">${Array.from({ length: count }, () => '<div class="skeleton-card"><div class="skeleton sk-img"></div><div class="skeleton sk-line"></div><div class="skeleton sk-line short"></div></div>').join('')}</div>`;
}

export function photoCard(photo, { selectable = false, selected = false, viewPerson = null } = {}) {
  const strong = (photo.people || []).filter((p) => p.classification === 'with_person');
  const possible = (photo.people || []).filter((p) => p.classification === 'possible_person');
  let info = classInfo(photo.classification);
  if (viewPerson) {
    const who = viewPerson.is_any ? null : (viewPerson.is_owner ? 'you' : viewPerson.name);
    if (photo.classification === 'with_me') {
      if (viewPerson.is_any) {
        info = strong.length > 1
          ? { label: `With ${strong.length} people`, tone: 'mint', icon: 'user-check' }
          : { label: `With ${strong[0]?.is_owner ? 'you' : (strong[0]?.name || 'person')}`, tone: 'mint', icon: 'user-check' };
      } else {
        info = { label: `With ${who}`, tone: 'mint', icon: 'user-check' };
      }
    } else if (photo.classification === 'possible') {
      info = { label: viewPerson.is_any ? 'Maybe someone' : `Maybe ${who}`, tone: 'amber', icon: 'circle-help' };
    } else if (photo.classification === 'without_me') {
      info = { label: viewPerson.is_any ? 'No one matched' : `Not ${who}`, tone: 'slate', icon: 'user-x' };
    }
  } else if (strong.length) {
    info = strong.length > 1
      ? { label: `With ${strong.length} people`, tone: 'mint', icon: 'user-check' }
      : { label: `With ${strong[0].is_owner ? 'you' : strong[0].name}`, tone: 'mint', icon: 'user-check' };
  } else if (possible.length) {
    info = { label: possible.length > 1 ? `Maybe ${possible.length} people` : `Maybe ${possible[0].is_owner ? 'you' : possible[0].name}`, tone: 'amber', icon: 'circle-help' };
  }
  const pct = scorePct(photo.score);
  const tone = photo.classification === 'with_me' ? 'mint' : (photo.classification === 'possible' ? 'amber' : 'slate');
  return `<button type="button" class="photo-card ${selected ? 'is-selected' : ''} ${selectable ? 'is-selectable' : ''}" data-photo-id="${esc(photo.id)}" aria-label="${esc(photo.filename)}${pct !== null ? `, ${pct}% match` : ''}">
    <span class="img-wrap"><img src="${esc(photo.thumb_url)}" alt="" loading="lazy" decoding="async"><span class="img-fallback">${icon('image')}</span></span>
    <span class="photo-shade"></span>
    <span class="badge badge-${info.tone} photo-badge">${icon(info.icon)}<span>${info.label}</span></span>
    ${pct !== null ? `<span class="photo-score">${scoreRing(photo.score, tone)}</span>` : ''}
    ${selectable ? `<span class="select-mark">${icon('check')}</span>` : ''}
    ${photoPeopleChips(photo)}
    <span class="photo-meta"><span class="photo-name">${esc(photo.filename)}</span><span class="photo-date">${fmtDate(photo.taken_at)}</span></span>
  </button>`;
}

export function setButtonLoading(btn, loading, loadingText = 'Working…') {
  if (!btn) return;
  if (loading) {
    if (!btn.dataset.originalHtml) btn.dataset.originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('is-loading');
    btn.innerHTML = `<span class="spinner spinner-sm"></span><span>${esc(loadingText)}</span>`;
    refreshIcons(btn);
  } else {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    if (btn.dataset.originalHtml) { btn.innerHTML = btn.dataset.originalHtml; delete btn.dataset.originalHtml; refreshIcons(btn); }
  }
}
