// Single writer for shared state, so rapid clicks and Stop can't race each other.
const IDLE = { recording: null, replay: null, steps: [], status: 'Idle' };
let queue = Promise.resolve();

async function handle(msg, sender) {
  const s = { ...IDLE, ...(await chrome.storage.local.get(null)) };
  const tabId = sender.tab?.id;
  switch (msg.type) {
    case 'whoami':
      return tabId;
    case 'startRecording':
      await chrome.storage.local.set({ recording: { tabId: msg.tabId }, replay: null, steps: [], status: 'Recording' });
      break;
    case 'step':
      if (s.recording?.tabId !== tabId) break;
      await chrome.storage.local.set({ steps: [...s.steps, { step: s.steps.length + 1, ...msg.step }] });
      break;
    case 'stopRecording':
      await chrome.storage.local.set({ recording: null, status: `Recorded ${s.steps.length} step(s)` });
      break;
    case 'startReplay':
      if (!s.steps.length) break;
      await chrome.storage.local.set({
        recording: null,
        status: 'Replaying',
        replay: { runId: crypto.randomUUID(), tabId: msg.tabId, index: 0, loop: 0, ...msg.options }
      });
      break;
    case 'update': // progress from the replaying page; ignored if that run was stopped
      if (s.replay?.runId !== msg.runId) return false;
      await chrome.storage.local.set({ replay: { ...s.replay, ...msg.patch }, status: msg.status || s.status });
      return true;
    case 'end':
      if (s.replay?.runId !== msg.runId) return false;
      await chrome.storage.local.set({ replay: null, status: msg.status });
      return true;
    case 'stopReplay':
      await chrome.storage.local.set({ replay: null, status: 'Replay stopped' });
      break;
  }
  return true;
}

function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch(console.error);
  return result;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  enqueue(() => handle(msg, sender)).then(reply, () => reply(false));
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => enqueue(async () => {
  const { recording, replay } = await chrome.storage.local.get(['recording', 'replay']);
  if (recording?.tabId === tabId) await chrome.storage.local.set({ recording: null, status: 'Recording tab closed' });
  if (replay?.tabId === tabId) await chrome.storage.local.set({ replay: null, status: 'Replay tab closed' });
}));

// A browser restart must never resume an old run.
chrome.runtime.onStartup.addListener(() => chrome.storage.local.set({ recording: null, replay: null, status: 'Idle' }));