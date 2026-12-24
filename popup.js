const $ = (id) => document.getElementById(id);
const FIELDS = ['minDelay', 'maxDelay', 'loops', 'reload', 'unverified'];
const send = (msg) => chrome.runtime.sendMessage(msg);

const clamp = (id, lo, hi, fallback) => {
  const n = Math.round(Number($(id).value) || fallback);
  return ($(id).value = Math.min(hi, Math.max(lo, n)));
};

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'ping' });
  } catch {
    // Tab was open before the extension was loaded: inject now.
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  }
  return tab;
}

async function withTab(fn) {
  try {
    await fn((await activeTab()).id);
  } catch (err) {
    $('status').textContent = `Can't run on this page: ${err.message}`;
  }
}

function startReplay(loops) {
  const minDelay = clamp('minDelay', 100, 60000, 400);
  const options = {
    loops,
    minDelay,
    maxDelay: clamp('maxDelay', minDelay, 60000, 800),
    reload: $('reload').checked,
    unverified: $('unverified').checked
  };
  withTab((tabId) => send({ type: 'startReplay', tabId, options }));
}

async function render() {
  const { status = 'Idle', steps = [], recording, replay } = await chrome.storage.local.get(null);
  $('status').textContent = `${status} (${steps.length} step(s) saved)`;
  const busy = Boolean(recording || replay);
  $('record').disabled = busy;
  $('stopRecord').disabled = !recording;
  $('once').disabled = $('many').disabled = busy || !steps.length;
  $('export').disabled = !steps.length;
  $('stop').disabled = !replay;
}

$('record').onclick = () => withTab((tabId) => send({ type: 'startRecording', tabId }));
$('stopRecord').onclick = () => send({ type: 'stopRecording' });
$('once').onclick = () => startReplay(1);
$('many').onclick = () => startReplay(clamp('loops', 1, 500, 1));
$('stop').onclick = () => send({ type: 'stopReplay' });

$('export').onclick = async () => {
  const { steps = [] } = await chrome.storage.local.get('steps');
  const blob = new Blob([JSON.stringify({ version: 1, steps }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `clicks-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

chrome.storage.local.get('settings').then(({ settings = {} }) => {
  for (const id of FIELDS) {
    const el = $(id);
    const key = el.type === 'checkbox' ? 'checked' : 'value';
    if (id in settings) el[key] = settings[id];
    el.onchange = () => chrome.storage.local.set({ settings: (settings = { ...settings, [id]: el[key] }) });
  }
});

chrome.storage.onChanged.addListener(render);
render();