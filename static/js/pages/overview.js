// Overview dashboard.
import {
  $, $$, esc, icon, refreshIcons, fmtBytes, fmtDate, timeAgo, providerInfo, photoCard, toast, setButtonLoading, personAvatar,
} from '../ui.js';

function indexBannerInner(s) {
  const pct = Math.round(Number(s.percent) || 0);
  const label = s.phase === 'listing' ? `Looking through ${esc(s.current_source || 'your photos')}…` : (s.phase === 'starting' ? 'Warming up the face engine…' : (s.current ? `Reading ${esc(s.current)}` : 'Scanning your library…'));
  const counts = s.total > 0 ? `${s.processed || 0} of ${s.total} photos · ${s.added || 0} new · ${s.skipped || 0} unchanged${s.errors ? ` · ${s.errors} skipped with issues` : ''}` : (s.message || 'Preparing…');
  return `<div class="index-banner-main">
      <div class="index-banner-icon"><span class="spinner"></span></div>
      <div class="index-banner-copy">
        <div class="index-banner-title"><strong>${s.phase === 'listing' ? 'Finding your photos' : 'Indexing faces on-device'}</strong><span class="index-pct">${pct}%</span></div>
        <div class="progress"><span style="width:${pct}%"></span></div>
        <div class="index-banner-meta"><span class="ellipsis">${counts}</span><span class="ellipsis index-current" title="${esc(s.current || '')}">${s.cancel_requested ? 'Stopping after this photo…' : label}</span></div>
      </div>
    </div>
    <button type="button" class="btn btn-ghost btn-sm" data-cancel-index ${s.cancel_requested ? 'disabled' : ''}>${s.cancel_requested ? 'Stopping…' : 'Stop scan'}</button>`;
}

function setupSteps(dash, prof, running) {
  const c = prof.summary || {};
  const sources = dash.sources || [];
  const people = prof.people || [];
  const enrolledPeople = people.filter((p) => p.enrolled);
  const scanned = (c.total || 0) > 0 || (dash.counts?.errors || 0) > 0;
  const extras = (c.without_me || 0) + (c.no_face || 0);
  return [
    {
      key: 'sources', title: 'Connect your photos', done: sources.length > 0,
      text: sources.length ? `${sources.length} folder${sources.length === 1 ? '' : 's'} connected` : 'This PC or a synced OneDrive, iCloud, Google Drive or Dropbox folder.',
      action: `<a class="btn btn-ghost btn-sm" href="#/storage">${sources.length ? 'Manage' : 'Add photos'}</a>`,
    },
    {
      key: 'face', title: 'Add your people', done: enrolledPeople.length > 0,
      text: enrolledPeople.length ? `${enrolledPeople.length} ${enrolledPeople.length === 1 ? 'person' : 'people'} enrolled on-device` : 'Scan yourself, family and friends — one clear photo each.',
      action: `<a class="btn btn-ghost btn-sm" href="#/scan">${enrolledPeople.length ? 'Add or refine' : 'Scan a face'}</a>`,
    },
    {
      key: 'scan', title: 'Index your library', done: scanned,
      text: running ? 'Scanning right now…' : scanned ? `${c.total || 0} photos indexed · ${dash.counts?.faces || 0} faces found` : 'FaceVault finds every face and builds searchable signatures.',
      action: scanned ? `<a class="btn btn-ghost btn-sm" href="#/library">Browse</a>` : (sources.length ? `<button class="btn btn-primary btn-sm" data-overview-scan ${running ? 'disabled' : ''}>${running ? 'Scanning…' : 'Scan now'}</button>` : `<a class="btn btn-ghost btn-sm" href="#/storage">Add photos</a>`),
    },
    {
      key: 'clean', title: 'Keep your people’s photos', done: scanned && enrolledPeople.length > 0 && extras === 0,
      text: !enrolledPeople.length || !scanned ? 'After scanning, review photos without your people.' : extras === 0 ? 'Nothing left to clear — your library is tidy.' : `${extras} photo${extras === 1 ? '' : 's'} without you ready to review.`,
      action: (enrolledPeople.length && scanned && extras > 0) ? `<a class="btn btn-ghost btn-sm" href="#/cleanup">Clean Up</a>` : '',
    },
  ];
}

function heroArtHTML(prof) {
  const thumb = prof.samples?.[0]?.thumb_url || (prof.people || []).find((p) => p.enrolled)?.cover_url;
  const chips = [
    ['cloud', 'OneDrive', 'chip-1'], ['cloud-sun', 'iCloud', 'chip-2'], ['triangle', 'Google Drive', 'chip-3'], ['hard-drive', 'This PC', 'chip-4'],
  ];
  return `<div class="hero-art" aria-hidden="true">
    <div class="hero-glow g1"></div><div class="hero-glow g2"></div>
    <div class="hero-ring r1"></div><div class="hero-ring r2"></div>
    <div class="hero-face ${thumb ? 'has-thumb' : ''}">
      ${thumb ? `<img src="${esc(thumb)}" alt="">` : icon('scan-face')}
      <span class="hero-face-badge">${icon('shield-check')}</span>
    </div>
    <div class="hero-float-card">
      <span class="hero-float-icon">${icon('sparkles')}</span>
      <div><strong>${prof.enrolled ? 'Face ID ready' : 'Ready to scan'}</strong><span>${prof.enrolled ? 'Matching on-device' : 'Takes 5 seconds'}</span></div>
    </div>
    ${chips.map(([ic, label, cls]) => `<span class="hero-chip ${cls}">${icon(ic)}<span>${label}</span></span>`).join('')}
  </div>`;
}

function animateNumbers(root) {
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  $$('.metric-value[data-count]', root).forEach((el) => {
    const target = Number(el.dataset.count) || 0;
    if (target <= 0) return;
    const start = performance.now();
    const dur = 650;
    const step = (now) => {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = Math.round(target * eased).toLocaleString();
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

export async function loadOverview(pageEl, ctx) {
  await ctx.refreshCore();
  const dash = ctx.state.dashboard;
  const prof = ctx.state.profile;
  const info = ctx.state.info || {};
  const c = prof.summary || {};
  const counts = dash.counts || {};
  const sources = dash.sources || [];
  const recents = dash.recents || [];
  const enrolled = !!prof.enrolled;
  const anyEnrolled = !!prof.any_enrolled;
  const people = prof.people || [];
  const enrolledPeople = people.filter((p) => p.enrolled);
  const name = esc(prof.name || 'Me');
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const total = c.total || 0;
  const withMe = c.with_me || 0;
  const possible = c.possible || 0;
  const withoutMe = c.without_me || 0;
  const noFace = c.no_face || 0;
  const notYou = withoutMe + noFace;
  const running = Boolean(dash.index?.running);
  const steps = setupSteps(dash, prof, running);
  const doneCount = steps.filter((s) => s.done).length;

  const stats = [
    { key: 'with', label: 'Photos with you', value: withMe, icon: 'user-check', tone: 'mint', href: '#/my-photos', sub: enrolled ? (withMe ? 'Strong matches, ready to gather' : 'No strong matches yet') : (anyEnrolled ? 'Scan your face to add yourself' : 'Scan your face to start finding yourself'), },
    { key: 'maybe', label: 'Maybe you', value: possible, icon: 'circle-help', tone: 'amber', href: '#/library?filter=possible', sub: possible ? 'Close calls worth a quick look' : 'No uncertain matches right now', },
    { key: 'not', label: 'Without you', value: notYou, icon: 'user-x', tone: 'coral', href: '#/cleanup', sub: enrolled ? `${withoutMe} with other faces · ${noFace} with no face` : 'Unlocks after your face scan', },
    { key: 'all', label: 'In your library', value: total, icon: 'images', tone: 'indigo', href: '#/library', sub: `${counts.faces || 0} faces indexed · ${enrolledPeople.length} ${enrolledPeople.length === 1 ? 'person' : 'people'} enrolled${counts.errors ? ` · ${counts.errors} unreadable` : ''}`, },
  ];

  const ownerPerson = people.find((x) => x.is_owner);
  const recentView = ownerPerson?.enrolled ? ownerPerson : { is_any: true, name: 'Anyone I know' };
  const recentInner = recents.length
    ? `<div class="photo-grid photo-grid-compact">${recents.map((p) => photoCard(p, { viewPerson: recentView })).join('')}</div>`
    : (!enrolled
      ? `<div class="recent-empty">${icon('scan-face')}<div><strong>${anyEnrolled ? 'Add yourself to see your matches here' : 'Your matches will show up here'}</strong><span>${anyEnrolled ? 'Your other people are already enrolled. Scan your own face to collect every photo of you too.' : 'Scan your face once and FaceVault will pull every photo of you out of your library.'}</span></div><a class="btn btn-primary btn-sm" href="#/scan">${icon('scan-face')}<span>Scan my face</span></a></div>`
      : total === 0
        ? `<div class="recent-empty">${icon('folder-search')}<div><strong>No indexed photos yet</strong><span>${sources.length ? 'Your sources are connected. Run a scan and your photos will appear here.' : 'Add your photos from OneDrive, iCloud, Google Drive or this PC to get started.'}</span></div>${sources.length ? `<button class="btn btn-primary btn-sm" data-overview-scan ${running ? 'disabled' : ''}>${icon(running ? 'loader-circle' : 'scan-search')}<span>${running ? 'Scanning…' : 'Scan library'}</span></button>` : `<a class="btn btn-primary btn-sm" href="#/storage">${icon('plus')}<span>Add photos</span></a>`}</div>`
        : `<div class="recent-empty">${icon('search-x')}<div><strong>No strong matches yet</strong><span>Nothing crossed your strong-match threshold. Review possible matches or try a more lenient sensitivity.</span></div><a class="btn btn-ghost btn-sm" href="#/library?filter=possible">Review possible</a></div>`);

  const sourcesMini = sources.length
    ? sources.slice(0, 4).map((s) => {
      const p = providerInfo(s.provider);
      return `<div class="source-mini">
        <span class="source-mini-icon tone-${p.tone}">${icon(p.icon)}</span>
        <div class="source-mini-copy"><strong class="ellipsis">${esc(s.name)}</strong><span class="ellipsis" title="${esc(s.path)}">${s.photo_count || 0} photos${s.error ? ` · ${esc(s.error)}` : ''}</span></div>
        <span class="status-dot ${s.status === 'ready' ? 'ok' : (s.status === 'scanning' ? 'busy' : 'err')}" title="${esc(s.status)}"></span>
      </div>`;
    }).join('') + (sources.length > 4 ? `<span class="muted small">+ ${sources.length - 4} more source${sources.length - 4 === 1 ? '' : 's'}</span>` : '')
    : `<div class="sources-mini-empty">${icon('cloud')}<span>No sources yet — add folders from any drive or cloud.</span><a class="btn btn-ghost btn-sm" href="#/storage">Add photos</a></div>`;

  pageEl.innerHTML = `
  <div class="overview-page">
    <section class="hero-card">
      <div class="hero-copy">
        <span class="eyebrow light">${icon('sparkles')} ${greeting}, ${name}</span>
        <h2>Every photo of your people,<br><em>found.</em></h2>
        <p>Scan yourself, family and friends once. FaceVault finds everyone across this PC and your synced folders — privately, right on your device.</p>
        <div class="hero-actions">
          <a class="btn btn-light btn-lg" href="#/scan">${icon('scan-face')}<span>${anyEnrolled ? 'Add a face' : 'Scan my face'}</span>${icon('arrow-right')}</a>
          <a class="btn btn-ghost-light btn-lg" href="#/storage">${icon('plus')}<span>Add photos</span></a>
        </div>
        <div class="hero-trust"><span>${icon('users')} Multiple people</span><span>${icon('shield-check')} On-device AI</span><span>${icon('rotate-ccw')} Restorable cleanup</span></div>
      </div>
      ${heroArtHTML(prof)}
    </section>

    <section class="index-banner card" id="overview-index" ${running ? '' : 'hidden'}>${running ? indexBannerInner(dash.index) : ''}</section>

    ${prof.accuracy?.pending_upgrade && !running ? `<section class="notice notice-amber overview-accuracy-notice">${icon('sparkles')}<span><strong>Upgrade ready.</strong> ${prof.accuracy.pending_faces ? `${prof.accuracy.pending_faces} face${prof.accuracy.pending_faces === 1 ? ' was' : 's were'} indexed with the older engine. ` : ''}${prof.accuracy.pending_photos ? `${prof.accuracy.pending_photos} photo${prof.accuracy.pending_photos === 1 ? '' : 's'} need sharpness &amp; duplicate hashes. ` : ''}Re-scan to refresh accuracy, blurry cleanup and near-duplicate detection. <button type="button" class="btn btn-primary btn-sm" data-overview-scan>${icon('scan-search')}<span>Upgrade now</span></button></span></section>` : ''}

    <section class="metric-grid" aria-label="Library summary">
      ${stats.map((s) => `
        <a class="metric-card card metric-${s.tone}" href="${s.href}">
          <div class="metric-top"><span class="metric-icon">${icon(s.icon)}</span><span class="metric-go">${icon('arrow-up-right')}</span></div>
          <div class="metric-value" data-count="${s.value}">${Number(s.value).toLocaleString()}</div>
          <div class="metric-label">${s.label}</div>
          <div class="metric-sub">${esc(s.sub)}</div>
        </a>`).join('')}
    </section>

    <section class="card overview-people-card">
      <div class="overview-people-head">
        <div><span class="eyebrow">Your people</span><h3>Who FaceVault recognizes</h3></div>
        <div class="overview-people-actions">
          <a class="btn btn-ghost btn-sm" href="#/people">${icon('users')}<span>Manage people</span></a>
          <a class="btn btn-primary btn-sm" href="#/scan?add=1">${icon('user-plus')}<span>Add person</span></a>
        </div>
      </div>
      <div class="overview-people-row">
        ${people.map((p) => `<a class="overview-person ${p.enrolled ? '' : 'is-empty'}" href="${p.enrolled ? `#/my-photos?person=${encodeURIComponent(p.id)}` : `#/scan?person=${encodeURIComponent(p.id)}`}">
          ${personAvatar(p, 'person-avatar-lg')}
          <span class="overview-person-copy"><strong>${esc(p.name)}${p.is_owner ? ' <em>you</em>' : ''}</strong><span>${p.enrolled ? `${p.photo_count || 0} photo${p.photo_count === 1 ? '' : 's'}${p.possible_count ? ` · ${p.possible_count} maybe` : ''}` : 'Scan needed'}</span></span>
          <span class="overview-person-go">${icon(p.enrolled ? 'arrow-up-right' : 'scan-face')}</span>
        </a>`).join('')}
        <a class="overview-person overview-person-add" href="#/scan?add=1">
          <span class="person-avatar person-avatar-initial person-avatar-add">${icon('plus')}</span>
          <span class="overview-person-copy"><strong>Add a person</strong><span>Scan a new face</span></span>
        </a>
      </div>
    </section>

    ${possible > 0 ? `<section class="card overview-review-card">
      <div class="overview-review-art">${icon('badge-check')}</div>
      <div class="overview-review-copy"><span class="eyebrow">Review Studio</span><h3>${possible} close call${possible === 1 ? '' : 's'} waiting for your answer</h3><p>Confirm or reject “Maybe” photos. Every answer becomes a new sample or a hard negative, so matching gets sharper as you go.</p></div>
      <a class="btn btn-primary" href="#/review">${icon('badge-check')}<span>Review ${possible} photo${possible === 1 ? '' : 's'}</span>${icon('arrow-right')}</a>
    </section>` : ''}

    <section class="overview-grid">
      <div class="card recent-card">
        <div class="card-head">
          <div><span class="eyebrow">Fresh finds</span><h3>Recent matches</h3></div>
          ${recents.length ? `<a class="link-arrow" href="#/my-photos">View all ${icon('arrow-right')}</a>` : ''}
        </div>
        ${recentInner}
      </div>

      <div class="overview-side">
        <div class="card setup-card">
          <div class="card-head">
            <div><span class="eyebrow">Getting started</span><h3>Your setup</h3></div>
            <span class="setup-count">${doneCount}<span>/4</span></span>
          </div>
          <div class="progress setup-progress"><span style="width:${(doneCount / 4) * 100}%"></span></div>
          <ul class="setup-list">
            ${steps.map((st, i) => `
              <li class="setup-item ${st.done ? 'done' : ''}">
                <span class="setup-check">${st.done ? icon('check') : (i + 1)}</span>
                <div class="setup-copy"><strong>${esc(st.title)}</strong><span>${esc(st.text)}</span></div>
                <div class="setup-action">${st.action}</div>
              </li>`).join('')}
          </ul>
        </div>

        <div class="card sources-mini-card">
          <div class="card-head">
            <div><span class="eyebrow">Connected</span><h3>Photo sources</h3></div>
            <a class="link-arrow" href="#/storage">Manage ${icon('arrow-right')}</a>
          </div>
          <div class="sources-mini">${sourcesMini}</div>
        </div>
      </div>
    </section>

    <section class="how-strip">
      <div class="how-head"><span class="eyebrow">Simple by design</span><h3>Three steps to a library that's <em>all about your people.</em></h3></div>
      <div class="how-grid">
        <div class="how-card"><span class="how-num">01</span><span class="how-icon tone-indigo">${icon('scan-face')}</span><h4>Add your people</h4><p>Take one clear photo per person. FaceVault turns each face into a private mathematical signature — not a stored face database.</p></div>
        <div class="how-card"><span class="how-num">02</span><span class="how-icon tone-violet">${icon('sparkles')}</span><h4>We find everyone everywhere</h4><p>Every indexed photo is searched on-device for every enrolled person, whether it lives on this PC or in a synced OneDrive, iCloud, Google Drive or Dropbox folder.</p></div>
        <div class="how-card"><span class="how-num">03</span><span class="how-icon tone-mint">${icon('folder-sync')}</span><h4>Gather &amp; clear safely</h4><p>Collect photos of the people you choose into one tidy folder. Everything else goes to a restorable Vault Trash — never auto-deleted.</p></div>
      </div>
    </section>
  </div>`;

  refreshIcons(pageEl);
  animateNumbers(pageEl);

  // events
  $$('.recent-card .photo-card', pageEl).forEach((card, idx) => {
    card.addEventListener('click', () => document.dispatchEvent(new CustomEvent('fv:open-lightbox', { detail: { items: recents, index: idx } })));
  });

  pageEl.addEventListener('click', async (ev) => {
    const scanBtn = ev.target.closest('[data-overview-scan]');
    if (scanBtn) {
      setButtonLoading(scanBtn, true, 'Starting scan…');
      try {
        await ctx.startIndex();
        toast('Scanning in the background. Your matches will update automatically.', 'info', 'Scan started');
        await ctx.rerenderCurrentPage(true);
      } catch (err) {
        toast(err.message, 'error');
        if (document.body.contains(scanBtn)) setButtonLoading(scanBtn, false);
      }
      return;
    }
    const cancelBtn = ev.target.closest('[data-cancel-index]');
    if (cancelBtn) {
      setButtonLoading(cancelBtn, true, 'Stopping…');
      try { await ctx.api('/api/index/cancel', { method: 'POST' }); toast('Stopping after the current photo. Progress is saved.', 'info'); }
      catch (err) { toast(err.message, 'error'); setButtonLoading(cancelBtn, false); }
    }
  });

  ctx.state.indexTick = (s) => {
    const el = $('#overview-index', pageEl);
    if (!el) return;
    if (s.running) { el.hidden = false; el.innerHTML = indexBannerInner(s); refreshIcons(el); }
    else el.hidden = true;
  };
}
