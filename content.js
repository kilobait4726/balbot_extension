(() => {
  const UI_ID = '__click_recorder_ui__';
  const ACTIONABLE = 'button, a[href], input, select, textarea, label, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [onclick]';
  const STEP_TIMEOUT = 15000;

  let tabId = null;
  let recording = false;
  let runningId = null;
  let leaving = false;
  let labelControl = null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (msg) => chrome.runtime.sendMessage(msg);
  const get = (keys) => chrome.storage.local.get(keys);

  // ---------- describing elements ----------
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  // Ignore counters such as "Next (2/5)" when comparing labels.
  const comparable = (t) => clean(t).replace(/\(\s*\d+[^)]*\)|\d+\s*\/\s*\d+/g, '').trim().toLowerCase();

  function labelOf(el) {
    const tag = el.tagName.toLowerCase();
    let text = '';
    if (tag === 'input') {
      if (['button', 'submit', 'reset'].includes(el.type)) text = el.value;
      else text = el.labels?.[0]?.innerText || el.name;
    } else if (tag !== 'select' && tag !== 'textarea') {
      text = el.innerText || el.textContent;
    }
    return clean(text || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt'));
  }

  const count = (css) => { try { return document.querySelectorAll(css).length; } catch { return 0; } };
  const stableId = (id) => id && !/\d{4,}|^:|:$|^(ember|react|mui|radix)[-_:]?\d/i.test(id);

  function cssPath(el) {
    const parts = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n !== el && stableId(n.id) && count('#' + CSS.escape(n.id)) === 1) {
        parts.unshift('#' + CSS.escape(n.id));
        break;
      }
      let part = CSS.escape(n.localName);
      const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.localName === n.localName) : [];
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(n) + 1})`;
      parts.unshift(part);
    }
    return parts.join(' > ');
  }

  function xPath(el) {
    const parts = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      let i = 1;
      for (let p = n.previousElementSibling; p; p = p.previousElementSibling) if (p.localName === n.localName) i++;
      parts.unshift(`*[local-name()='${n.localName}'][${i}]`);
    }
    return '/' + parts.join('/');
  }

  function selectorsFor(el) {
    const list = [];
    const add = (css) => { if (count(css) === 1) list.push(css); };
    const tag = CSS.escape(el.localName);
    if (stableId(el.id)) add('#' + CSS.escape(el.id));
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'data-qa', 'name', 'aria-label', 'href']) {
      const v = el.getAttribute(attr);
      if (v) add(`${tag}[${attr}="${CSS.escape(v)}"]`);
    }
    list.push(cssPath(el));
    return list;
  }

  function describe(el, event) {
    const r = el.getBoundingClientRect();
    const keyboard = event.detail === 0; // no real pointer position
    const x = keyboard ? r.left + r.width / 2 : event.clientX;
    const y = keyboard ? r.top + r.height / 2 : event.clientY;
    return {
      url: location.href,
      tag: el.localName,
      type: el.getAttribute('type'),
      text: labelOf(el),
      selectors: selectorsFor(el),
      xpath: xPath(el),
      coords: { xRatio: x / innerWidth, yRatio: y / innerHeight, scrollX, scrollY }
    };
  }

  // ---------- recording ----------
  const isOwnUI = (e) => e.composedPath().some((n) => n.id === UI_ID);

  window.addEventListener('click', (e) => {
    if (!recording || !e.isTrusted || isOwnUI(e)) return;
    const raw = e.composedPath()[0];
    if (!(raw instanceof Element)) return;
    // Clicking a <label> makes the browser click its control too: keep one step.
    if (raw === labelControl) return;
    const el = raw.closest(ACTIONABLE) || raw;
    const label = raw.closest('label');
    if (label?.control && label.control !== raw) {
      labelControl = label.control;
      setTimeout(() => { labelControl = null; }, 0);
    }
    send({ type: 'step', step: describe(el, e) });
  }, true);

  // ---------- on-page status + stop button ----------
  function showUI(text, onStop) {
    if (!text) return document.getElementById(UI_ID)?.remove();
    let host = document.getElementById(UI_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = UI_ID;
      host.style.cssText = 'all:initial;position:fixed;right:12px;bottom:12px;z-index:2147483647';
      host.attachShadow({ mode: 'open' }).innerHTML =
        '<style>div{font:13px system-ui;background:#111;color:#fff;padding:8px 10px;border-radius:8px;display:flex;gap:10px;align-items:center}button{background:#d33;color:#fff;border:0;border-radius:5px;padding:4px 10px;cursor:pointer}</style><div><span></span><button>Stop</button></div>';
      document.documentElement.appendChild(host);
    }
    host.shadowRoot.querySelector('span').textContent = text;
    host.shadowRoot.querySelector('button').onclick = onStop;
  }

  // ---------- finding the target ----------
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };
  const enabled = (el) => !el.matches(':disabled') && el.getAttribute('aria-disabled') !== 'true';
  const sameKind = (el, s) =>
    el.localName === s.tag && el.getAttribute('type') === s.type &&
    (!s.text || comparable(labelOf(el)) === comparable(s.text));

  // Path without volatile ids, so /order/1234 matches /order/5678.
  const pageKey = (u) => {
    const { origin, pathname } = new URL(u);
    return origin + pathname.replace(/\/(\d+|[0-9a-f-]{16,})(?=\/|$)/gi, '/*');
  };

  function bySelector(step) {
    for (const css of step.selectors) {
      let found = [];
      try { found = document.querySelectorAll(css); } catch { /* bad selector */ }
      if (found.length === 1 && sameKind(found[0], step)) return found[0];
    }
    const x = document.evaluate(step.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    return x && sameKind(x, step) ? x : null;
  }

  function byCoords(step, allowUnverified) {
    const c = step.coords;
    scrollTo({ left: c.scrollX, top: c.scrollY, behavior: 'instant' });
    const hit = document.elementFromPoint(c.xRatio * innerWidth, c.yRatio * innerHeight);
    if (!hit || hit.id === UI_ID) return null;
    const el = hit.closest(ACTIONABLE) || hit;
    return allowUnverified || sameKind(el, step) ? el : null;
  }

  async function findTarget(step, options, alive) {
    const start = Date.now();
    while (Date.now() - start < STEP_TIMEOUT) {
      if (!(await alive())) return null;
      if (!leaving && pageKey(location.href) === pageKey(step.url)) {
        let el = bySelector(step);
        // Coordinates are a last resort, only after selectors have had time to appear.
        if (!el && Date.now() - start > STEP_TIMEOUT / 2) el = byCoords(step, options.unverified);
        if (el && visible(el) && enabled(el)) return el;
      }
      await sleep(200);
    }
    return null;
  }

  // Resolves after 300 ms without DOM changes (gives up waiting after 5 s).
  function settle() {
    return new Promise((resolve) => {
      let quiet;
      const done = () => { obs.disconnect(); clearTimeout(quiet); clearTimeout(cap); resolve(); };
      const bump = () => { clearTimeout(quiet); quiet = setTimeout(done, 300); };
      const obs = new MutationObserver(bump);
      obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true });
      const cap = setTimeout(done, 5000);
      bump();
    });
  }

  function click(el) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, composed: true, view: window, button: 0,
                   clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.focus?.({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', opts)); // SVG elements
  }

  function restart(url) {
    leaving = true;
    if (location.href === url) return location.reload();
    const hashOnly = location.href.split('#')[0] === url.split('#')[0];
    location.href = url;
    if (hashOnly) location.reload();
  }

  // ---------- replay ----------
  async function replay() {
    const first = (await get('replay')).replay;
    if (!first || first.tabId !== tabId || runningId === first.runId) return;
    const runId = (runningId = first.runId);
    const alive = async () => (await get('replay')).replay?.runId === runId;
    const stop = () => send({ type: 'stopReplay' });

    await settle();
    while (await alive()) {
      if (leaving) { await sleep(200); continue; } // the next page will resume
      const { replay: state, steps } = await get(['replay', 'steps']);
      if (state?.runId !== runId) break;

      if (state.index >= steps.length) { // one full run finished
        const loop = state.loop + 1;
        if (loop >= state.loops) {
          if (await send({ type: 'end', runId, status: `Done: ${loop} run(s)` })) {
            if (state.reload) restart(steps[0].url);
          }
          break;
        }
        if (!(await send({ type: 'update', runId, patch: { loop, index: 0 } }))) break;
        if (state.reload) { restart(steps[0].url); break; }
        continue;
      }

      const step = steps[state.index];
      const label = `Run ${state.loop + 1}/${state.loops}, step ${state.index + 1}/${steps.length}`;
      showUI(label, stop);

      await sleep(state.minDelay + Math.random() * (state.maxDelay - state.minDelay));
      const el = await findTarget(step, state, alive);
      if (!(await alive())) break;
      if (leaving) continue;
      if (!el) {
        await send({ type: 'end', runId, status: `Stopped at step ${step.step}: "${step.text || step.tag}" not found` });
        break;
      }
      // Save progress BEFORE clicking, so a navigation can't repeat this step.
      if (!(await send({ type: 'update', runId, status: label, patch: { index: state.index + 1 } }))) break;
      click(el);
      await sleep(100);
      await settle();
    }
    if (runningId === runId) runningId = null;
  }

  // ---------- lifecycle ----------
  async function sync() {
    const { recording: rec, replay: rep, steps = [], status } = await get(null);
    recording = rec?.tabId === tabId;
    if (recording) showUI(`Recording: ${steps.length} step(s)`, () => send({ type: 'stopRecording' }));
    else if (rep?.tabId === tabId) replay();
    else if (document.getElementById(UI_ID)) {
      showUI(status, () => showUI(null));
      setTimeout(() => { if (!recording && !runningId) showUI(null); }, 4000);
    }
  }

  // Don't keep clicking the old page while the next one is loading.
  window.addEventListener('beforeunload', () => {
    leaving = true;
    setTimeout(() => { leaving = false; }, STEP_TIMEOUT); // cancelled navigation or download
  });
  window.addEventListener('pageshow', (e) => { if (e.persisted) { leaving = false; sync(); } });

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => { if (msg.type === 'ping') reply(true); });

  send({ type: 'whoami' }).then((id) => {
    tabId = id;
    chrome.storage.onChanged.addListener(sync);
    sync();
  });
})();