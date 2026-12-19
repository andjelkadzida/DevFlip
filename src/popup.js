'use strict';
const ext = globalThis.browser ?? globalThis.chrome;

const OPTION_IDS = ['enableDevConsole', 'disableAggregateCoverage', 'disableLws'];
const ORIGINS = ext.runtime.getManifest().host_permissions;

async function init() {
  // Options
  const { options = {} } = await ext.storage.local.get('options');
  for (const id of OPTION_IDS) {
    const box = document.getElementById(id);
    box.checked = id in options ? options[id] : true;
    box.addEventListener('change', saveOptions);
  }

  // Shortcut as configured by the user
  try {
    const cmds = await ext.commands.getAll();
    const cmd = cmds.find((c) => c.name === 'run-sf-dev-toggles');
    document.getElementById('shortcut').textContent = (cmd && cmd.shortcut) || 'not set';
  } catch (_) { /* ignore */ }
  const ua = navigator.userAgent;
  document.getElementById('shortcutHelp').textContent = /Firefox/.test(ua)
    ? 'Change the shortcut: about:addons \u2192 \u2699 \u2192 Manage Extension Shortcuts.'
    : /Edg\//.test(ua)
      ? 'Change the shortcut: edge://extensions/shortcuts'
      : /Safari/.test(ua) && !/Chrome/.test(ua)
        ? 'Change the shortcut in Safari \u2192 Settings \u2192 Extensions.'
        : 'Change the shortcut: chrome://extensions/shortcuts';

  // Host access (Firefox/Safari may ask the user to grant it)
  const granted = await ext.permissions.contains({ origins: ORIGINS });
  document.getElementById('grant').hidden = granted;
  document.getElementById('grantBtn').addEventListener('click', async () => {
    const ok = await ext.permissions.request({ origins: ORIGINS });
    document.getElementById('grant').hidden = ok;
  });

  document.getElementById('run').addEventListener('click', async () => {
    await saveOptions();
    await ext.runtime.sendMessage({ type: 'run' });
    window.close();
  });

  // Once DevFlip has seen Developer Console on in an org, it doesn't open Setup to check it
  // again. If someone turned it off since, this makes the next run check it in Setup.
  document.getElementById('recheckDevConsole').addEventListener('click', async (e) => {
    const all = await ext.storage.local.get(null);
    const updates = {};
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith('org:') && value && value.devConsoleOn) updates[key] = { ...value, devConsoleOn: false };
    }
    if (Object.keys(updates).length) await ext.storage.local.set(updates);
    e.target.textContent = 'Developer Console will be checked in Setup on the next run.';
    e.target.disabled = true;
  });

  document.getElementById('demo').addEventListener('click', async () => {
    await ext.tabs.create({ url: ext.runtime.getURL('demo.html') });
    window.close();
  });

  renderLog((await ext.storage.local.get('lastRun')).lastRun);
  ext.storage.onChanged.addListener((changes) => {
    if (changes.lastRun) renderLog(changes.lastRun.newValue);
  });
}

async function saveOptions() {
  const options = {};
  for (const id of OPTION_IDS) options[id] = document.getElementById(id).checked;
  await ext.storage.local.set({ options });
}

function renderLog(run) {
  const status = document.getElementById('lastStatus');
  const log = document.getElementById('log');
  if (!run) return;
  status.textContent = { ok: '\u2713', error: '\u2717', running: '\u2026' }[run.status] || '';
  status.className = run.status;
  log.textContent = new Date(run.at).toLocaleString() + '\n' + run.lines.join('\n');
}

init();
