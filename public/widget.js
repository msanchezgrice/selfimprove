/*
 * Ships Itself feedback widget.
 *
 * <script src="https://shipsitself.com/widget.js" data-project="..." async></script>
 *
 * Optional attributes:
 *   data-color, data-position (bottom-right|bottom-left), data-style (pill|button|tab),
 *   data-text, data-tags, data-voice, data-api
 *   data-avoid       "controls" (default) hides the floating trigger while it would sit
 *                    on top of a link, button, form field or code block; "content" also
 *                    yields to text and media; "off" disables the behaviour.
 *   data-hide-below  viewport width in px below which the floating trigger is not shown
 *                    (use together with an inline trigger).
 *
 * Inline triggers: any element with a `data-shipsitself-feedback` attribute opens the
 * panel when clicked. `window.ShipsItself.open() / close() / toggle()` do the same from code.
 * The floating trigger also steps aside while the host page shows a modal dialog.
 */
(function () {
  'use strict';

  const script = document.currentScript;
  const productUrl = script.src
    ? new URL(script.src).origin
    : 'https://shipsitself.com';
  const config = {
    projectId: script.getAttribute('data-project'),
    color: script.getAttribute('data-color') || '#6366f1',
    position: script.getAttribute('data-position') || 'bottom-right',
    style: script.getAttribute('data-style') || 'pill',
    text: script.getAttribute('data-text') || 'Feedback',
    tags: (script.getAttribute('data-tags') || 'bug,feature,improvement,question').split(',').map(t => t.trim()),
    voice: script.getAttribute('data-voice') === 'true',
    api: script.getAttribute('data-api') || productUrl,
    avoid: (script.getAttribute('data-avoid') || 'controls').toLowerCase(),
    hideBelow: parseInt(script.getAttribute('data-hide-below') || '', 10) || 0,
  };

  if (!config.projectId) {
    console.error('[Ships Itself] Missing data-project attribute');
    return;
  }

  // Fetch remote config from API, fall back to data-attributes on failure
  async function loadConfig() {
    try {
      const apiBase = config.api || (script.src ? new URL(script.src).origin : '');
      if (!apiBase) return true;
      const res = await fetch(apiBase + '/api/projects/' + config.projectId + '/widget-config', {
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const remote = await res.json();
        if (remote.enabled === false) return false;
        if (remote.color) config.color = remote.color;
        if (remote.position) config.position = remote.position;
        if (remote.style) config.style = remote.style;
        if (remote.text) config.text = remote.text;
        if (remote.tags) config.tags = remote.tags;
        if (remote.voice !== undefined) config.voice = remote.voice;
      }
    } catch (_) { /* fall back to data attributes */ }
    return true;
  }

  loadConfig().then(function (enabled) {
    if (enabled === false) return;
    render();
  });

  function render() {

  const isLeft = config.position === 'bottom-left';
  const supportsVoice = config.voice && typeof MediaRecorder !== 'undefined';

  const host = document.createElement('div');
  host.id = 'selfimprove-widget';
  document.body.appendChild(host);

  const shadow = host.attachShadow({ mode: 'closed' });

  // --- CSS ---
  const styles = document.createElement('style');
  styles.textContent = `
    *,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}

    .si-trigger{
      position:fixed;bottom:calc(20px + env(safe-area-inset-bottom,0px));${isLeft ? 'left' : 'right'}:20px;
      z-index:2147483646;display:flex;align-items:center;gap:8px;
      background:${config.color};color:#fff;border:none;cursor:pointer;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
      font-size:14px;font-weight:600;line-height:1;
      box-shadow:0 4px 12px rgba(0,0,0,.15);
      transition:transform .2s,opacity .2s;
    }
    .si-trigger:hover{transform:translateY(-2px);box-shadow:0 6px 20px rgba(0,0,0,.2);}
    .si-trigger:focus-visible{outline:2px solid #fff;outline-offset:0;box-shadow:0 0 0 4px ${config.color};}

    /* pill */
    .si-trigger--pill{border-radius:50px;padding:12px 20px;}

    /* button */
    .si-trigger--button{border-radius:10px;padding:10px 18px;}

    /* tab */
    .si-trigger--tab{
      border-radius:${isLeft ? '0 8px 8px 0' : '8px 0 0 8px'};
      padding:14px 10px;writing-mode:vertical-rl;text-orientation:mixed;
      bottom:auto;top:50%;transform:translateY(-50%);
      ${isLeft ? 'left:0' : 'right:0'};
    }
    .si-trigger--tab:hover{transform:translateY(-50%) ${isLeft ? 'translateX(2px)' : 'translateX(-2px)'};}

    .si-trigger.si-hidden{pointer-events:none;opacity:0;transform:scale(.9);}
    /* stepping aside: over a control/code block, or while the page shows a modal */
    .si-trigger.si-avoiding{pointer-events:none;opacity:0;visibility:hidden;transition:opacity .2s,visibility 0s .2s;}

    /* panel */
    .si-panel{
      position:fixed;bottom:calc(80px + env(safe-area-inset-bottom,0px));${isLeft ? 'left' : 'right'}:20px;
      z-index:2147483647;width:min(340px,calc(100vw - 40px));max-height:min(400px,calc(100vh - 100px));
      background:#fff;border-radius:16px;
      box-shadow:0 12px 40px rgba(0,0,0,.12),0 0 0 1px rgba(0,0,0,.05);
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
      display:flex;flex-direction:column;overflow:hidden;
      transform:translateY(16px);opacity:0;pointer-events:none;
      transition:transform .25s ease,opacity .25s ease;
    }
    .si-panel.si-open{transform:translateY(0);opacity:1;pointer-events:auto;}

    .si-panel__header{
      display:flex;align-items:center;justify-content:space-between;
      padding:16px;border-bottom:1px solid #f0f0f0;
    }
    .si-panel__title{font-size:15px;font-weight:700;color:#111;}
    .si-panel__close{
      background:none;border:none;cursor:pointer;color:#999;font-size:20px;
      width:28px;height:28px;display:flex;align-items:center;justify-content:center;
      border-radius:8px;transition:background .15s;
    }
    .si-panel__close:hover{background:#f5f5f5;color:#333;}

    .si-panel__body{padding:16px;overflow-y:auto;flex:1;}

    .si-tags{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;}
    .si-tag{
      padding:6px 12px;border-radius:20px;border:1.5px solid #e0e0e0;
      background:#fff;cursor:pointer;font-size:12px;font-weight:500;color:#555;
      transition:all .15s;
    }
    .si-tag:hover{border-color:${config.color};color:${config.color};}
    .si-tag.si-active{
      background:${config.color};color:#fff;border-color:${config.color};
    }

    .si-textarea{
      width:100%;min-height:80px;border:1.5px solid #e0e0e0;border-radius:10px;
      padding:10px 12px;font-size:13px;font-family:inherit;resize:vertical;
      outline:none;transition:border-color .15s;color:#333;
    }
    .si-textarea::placeholder{color:#aaa;}
    .si-textarea:focus{border-color:${config.color};}

    .si-actions{display:flex;gap:8px;margin-top:12px;align-items:center;}

    .si-btn{
      flex:1;padding:10px 0;border:none;border-radius:10px;
      background:${config.color};color:#fff;font-size:13px;font-weight:600;
      cursor:pointer;transition:opacity .15s;font-family:inherit;
    }
    .si-btn:hover{opacity:.9;}
    .si-btn:disabled{opacity:.5;cursor:not-allowed;}

    .si-mic{
      width:38px;height:38px;border-radius:10px;border:1.5px solid #e0e0e0;
      background:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;
      transition:all .15s;flex-shrink:0;
    }
    .si-mic:hover{border-color:${config.color};}
    .si-mic.si-recording{
      background:#fee2e2;border-color:#ef4444;animation:si-pulse 1.2s infinite;
    }
    .si-mic svg{width:18px;height:18px;}

    @keyframes si-pulse{
      0%,100%{box-shadow:0 0 0 0 rgba(239,68,68,.3);}
      50%{box-shadow:0 0 0 6px rgba(239,68,68,0);}
    }

    .si-footer{
      padding:10px 16px;border-top:1px solid #f0f0f0;text-align:center;
    }
    .si-footer a{
      color:#bbb;font-size:11px;text-decoration:none;font-weight:500;
      transition:color .15s;
    }
    .si-footer a:hover{color:${config.color};}

    .si-status{
      text-align:center;padding:24px 16px;font-size:14px;color:#555;font-weight:500;
    }
    .si-status--success{color:#10b981;}

    /* tab-style panel positioning */
    .si-panel--tab{
      bottom:auto;top:50%;transform:translateY(-50%) translateX(${isLeft ? '-16px' : '16px'});
      ${isLeft ? 'left:50px' : 'right:50px'};
    }
    .si-panel--tab.si-open{transform:translateY(-50%) translateX(0);}

    /* mobile */
    @media(max-width:480px){
      .si-trigger--pill,.si-trigger--button{
        bottom:calc(16px + env(safe-area-inset-bottom,0px));${isLeft ? 'left' : 'right'}:16px;
        padding:10px 16px;font-size:13px;
      }
      .si-trigger--tab{display:none;}
      .si-panel,.si-panel--tab{
        left:12px;right:12px;bottom:calc(68px + env(safe-area-inset-bottom,0px));top:auto;
        width:auto;max-height:calc(100vh - 96px);border-radius:16px;
        transform:translateY(16px);
        overflow-y:auto;
      }
      .si-panel.si-open,.si-panel--tab.si-open{transform:translateY(0);}
    }
    ${config.hideBelow > 0 ? `
    /* data-hide-below: no floating trigger on small viewports (inline triggers still open the panel) */
    @media(max-width:${config.hideBelow - 1}px){
      .si-trigger{display:none !important;}
      .si-panel,.si-panel--tab{bottom:calc(16px + env(safe-area-inset-bottom,0px));}
    }` : ''}
  `;
  shadow.appendChild(styles);

  // --- Trigger button ---
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = `si-trigger si-trigger--${config.style}`;
  trigger.textContent = config.text;
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  shadow.appendChild(trigger);

  // --- Panel ---
  const panel = document.createElement('div');
  panel.className = `si-panel${config.style === 'tab' ? ' si-panel--tab' : ''}`;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', config.text);
  panel.innerHTML = `
    <div class="si-panel__header">
      <span class="si-panel__title">${config.text}</span>
      <button class="si-panel__close" aria-label="Close">&times;</button>
    </div>
    <div class="si-panel__body">
      <div class="si-tags"></div>
      <textarea class="si-textarea" placeholder="What's on your mind?" rows="3"></textarea>
      <div class="si-actions">
        <button class="si-btn" disabled>Send</button>
      </div>
    </div>
    <div class="si-footer">
      <a href="${productUrl}" target="_blank" rel="noopener">Powered by Ships Itself</a>
    </div>
  `;
  shadow.appendChild(panel);

  // --- References ---
  const closeBtn = panel.querySelector('.si-panel__close');
  const tagsContainer = panel.querySelector('.si-tags');
  const textarea = panel.querySelector('.si-textarea');
  const sendBtn = panel.querySelector('.si-btn');
  const actionsRow = panel.querySelector('.si-actions');
  const body = panel.querySelector('.si-panel__body');

  // --- State ---
  let isOpen = false;
  let selectedTags = [];
  let recording = false;
  let mediaRecorder = null;

  // --- Tags ---
  config.tags.forEach(tag => {
    const el = document.createElement('button');
    el.className = 'si-tag';
    el.textContent = tag;
    el.addEventListener('click', () => {
      const idx = selectedTags.indexOf(tag);
      if (idx === -1) { selectedTags.push(tag); el.classList.add('si-active'); }
      else { selectedTags.splice(idx, 1); el.classList.remove('si-active'); }
      updateSendState();
    });
    tagsContainer.appendChild(el);
  });

  // --- Voice button ---
  let micBtn = null;
  if (supportsVoice) {
    micBtn = document.createElement('button');
    micBtn.className = 'si-mic';
    micBtn.title = 'Record voice feedback';
    micBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>`;
    actionsRow.insertBefore(micBtn, sendBtn);
  }

  // --- Helpers ---
  function updateSendState() {
    sendBtn.disabled = !textarea.value.trim() && selectedTags.length === 0;
  }

  function toggle(forceOpen) {
    isOpen = typeof forceOpen === 'boolean' ? forceOpen : !isOpen;
    panel.classList.toggle('si-open', isOpen);
    trigger.setAttribute('aria-expanded', String(isOpen));
    if (config.style !== 'tab') {
      trigger.classList.toggle('si-hidden', isOpen);
    }
    if (!isOpen) scheduleAvoidCheck();
  }

  // --- Stay out of the way -------------------------------------------------
  // The floating trigger must never block the host page: it steps aside while
  // it would cover something the visitor needs to click or read exactly, and
  // while the page is showing its own modal/drawer.
  const AVOID_CONTROLS = 'a[href],button,input,select,textarea,label,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[contenteditable]:not([contenteditable="false"]),pre,code,kbd,samp,iframe,video,[data-shipsitself-avoid]';
  const AVOID_MEDIA = 'img,picture,svg,canvas,table';

  function isInlineScrollLocked() {
    const root = document.documentElement;
    const pageBody = document.body;
    return root.style.overflow === 'hidden' || root.style.overflowY === 'hidden' ||
      pageBody.style.overflow === 'hidden' || pageBody.style.overflowY === 'hidden' ||
      root.hasAttribute('data-scroll-locked') || pageBody.hasAttribute('data-scroll-locked');
  }
  // App shells that are permanently scroll-locked must not hide the trigger forever.
  const lockedAtLoad = isInlineScrollLocked();

  function pageHasModal() {
    if (isInlineScrollLocked() && !lockedAtLoad) return true;
    const modals = document.querySelectorAll('[aria-modal="true"],dialog[open]');
    for (let i = 0; i < modals.length; i++) {
      if (modals[i].getClientRects().length > 0) return true;
    }
    return false;
  }

  function textIntersects(el, rect) {
    const nodes = el.childNodes;
    const range = document.createRange();
    for (let i = 0, seen = 0; i < nodes.length && seen < 20; i++) {
      const node = nodes[i];
      if (node.nodeType !== 3 || !node.nodeValue.trim()) continue;
      seen++;
      range.selectNodeContents(node);
      const boxes = range.getClientRects();
      for (let b = 0; b < boxes.length; b++) {
        const box = boxes[b];
        if (box.right > rect.left && box.left < rect.right && box.bottom > rect.top && box.top < rect.bottom) return true;
      }
    }
    return false;
  }

  function coversPageContent() {
    if (config.avoid === 'off') return false;
    const rect = trigger.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const yieldToContent = config.avoid === 'content';
    // Sample a grid over the trigger plus a clearance margin. With the grid
    // step no larger than the margin, anything at least STEP px in each
    // dimension that touches the trigger contains a sample point, so a line
    // of text that only clips the trigger's edge is still found.
    const STEP = 8;
    const area = {
      left: rect.left - STEP, right: rect.right + STEP,
      top: rect.top - STEP, bottom: rect.bottom + STEP,
    };
    const checked = [];
    for (let x = area.left; x <= area.right; x += STEP) {
      for (let y = area.top; y <= area.bottom; y += STEP) {
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
        const stack = document.elementsFromPoint(x, y);
        for (let k = 0; k < stack.length; k++) {
          const el = stack[k];
          if (el === host || el === document.documentElement || el === document.body) continue;
          // Only the topmost page element under this point matters, once.
          if (checked.indexOf(el) !== -1) break;
          checked.push(el);
          if (el.closest(AVOID_CONTROLS)) return true;
          if (yieldToContent && (el.closest(AVOID_MEDIA) || textIntersects(el, area))) return true;
          break;
        }
      }
    }
    return false;
  }

  function checkAvoid() {
    if (isOpen && config.style !== 'tab') return;
    const stepAside = pageHasModal() || coversPageContent();
    trigger.classList.toggle('si-avoiding', stepAside);
    if (stepAside) trigger.setAttribute('tabindex', '-1');
    else trigger.removeAttribute('tabindex');
  }

  // Re-evaluate only once things settle, so the trigger never flickers mid-scroll.
  let avoidTimer = null;
  function scheduleAvoidCheck() {
    if (avoidTimer) clearTimeout(avoidTimer);
    avoidTimer = setTimeout(function () { avoidTimer = null; checkAvoid(); }, 140);
  }

  window.addEventListener('scroll', scheduleAvoidCheck, { passive: true, capture: true });
  window.addEventListener('resize', scheduleAvoidCheck, { passive: true });
  window.addEventListener('load', scheduleAvoidCheck);
  if (typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(scheduleAvoidCheck);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-scroll-locked'] });
    observer.observe(document.body, {
      attributes: true, attributeFilter: ['style', 'class', 'data-scroll-locked', 'aria-modal', 'open'],
      childList: true, subtree: true,
    });
  }
  scheduleAvoidCheck();

  function resetForm() {
    textarea.value = '';
    selectedTags = [];
    tagsContainer.querySelectorAll('.si-tag').forEach(t => t.classList.remove('si-active'));
    updateSendState();
  }

  function showStatus(message, success) {
    body.innerHTML = `<div class="si-status${success ? ' si-status--success' : ''}">${message}</div>`;
    if (success) {
      setTimeout(() => {
        toggle(false);
        setTimeout(() => restoreForm(), 300);
      }, 2000);
    }
  }

  function restoreForm() {
    body.innerHTML = '';
    body.appendChild(tagsContainer);
    body.appendChild(textarea);
    body.appendChild(actionsRow);
    resetForm();
  }

  // --- Events ---
  trigger.addEventListener('click', () => toggle());
  closeBtn.addEventListener('click', () => toggle(false));
  textarea.addEventListener('input', updateSendState);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && isOpen) toggle(false);
  });

  // Inline triggers: <a data-shipsitself-feedback> / <button data-shipsitself-feedback>
  document.addEventListener('click', function (e) {
    const target = e.target && e.target.closest ? e.target.closest('[data-shipsitself-feedback]') : null;
    if (!target) return;
    e.preventDefault();
    toggle(true);
  });

  window.ShipsItself = Object.assign(window.ShipsItself || {}, {
    open: function () { toggle(true); },
    close: function () { toggle(false); },
    toggle: function () { toggle(); },
  });

  // --- Send feedback ---
  sendBtn.addEventListener('click', async () => {
    const content = textarea.value.trim();
    if (!content && selectedTags.length === 0) return;

    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending...';

    try {
      const res = await fetch(`${config.api}/api/signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: config.projectId,
          type: 'feedback',
          content: content,
          metadata: {
            tags: selectedTags,
            page_url: window.location.href,
            page_title: document.title,
            referrer: document.referrer,
            viewport: window.innerWidth + 'x' + window.innerHeight,
            scroll_depth: Math.round((window.scrollY / (document.body.scrollHeight - window.innerHeight || 1)) * 100),
            selected_text: (window.getSelection() || '').toString().slice(0, 500),
            user_agent: navigator.userAgent,
            timestamp_local: new Date().toISOString(),
          },
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showStatus('Thanks! Your feedback was received.', true);
    } catch (err) {
      console.error('[Ships Itself]', err);
      showStatus('Something went wrong. Please try again.', false);
      setTimeout(() => restoreForm(), 2500);
    }
  });

  // --- Voice recording ---
  if (supportsVoice && micBtn) {
    micBtn.addEventListener('click', async () => {
      if (recording) {
        mediaRecorder.stop();
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const chunks = [];
        mediaRecorder = new MediaRecorder(stream);

        mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        };

        mediaRecorder.onstop = async () => {
          recording = false;
          micBtn.classList.remove('si-recording');
          stream.getTracks().forEach(t => t.stop());

          if (chunks.length === 0) return;

          showStatus('Processing...', false);

          try {
            const blob = new Blob(chunks, { type: mediaRecorder.mimeType || 'audio/webm' });
            const form = new FormData();
            form.append('audio', blob, 'feedback.webm');
            form.append('project_id', config.projectId);
            form.append('page_url', window.location.href);
            form.append('page_title', document.title);
            form.append('viewport', window.innerWidth + 'x' + window.innerHeight);

            const res = await fetch(`${config.api}/api/voice`, {
              method: 'POST',
              body: form,
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            showStatus('Thanks! Voice feedback received.', true);
          } catch (err) {
            console.error('[Ships Itself]', err);
            showStatus('Failed to send recording. Please try again.', false);
            setTimeout(() => restoreForm(), 2500);
          }
        };

        mediaRecorder.start();
        recording = true;
        micBtn.classList.add('si-recording');
      } catch (err) {
        console.error('[Ships Itself] Microphone access denied:', err);
      }
    });
  }

  } // end render
})();
