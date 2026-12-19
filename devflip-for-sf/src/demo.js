'use strict';
// Simulated org page. State lives in storage ("demoOrg"); background.js changes it when
// the shortcut is pressed on this tab. Nothing here talks to the network.
const ext = globalThis.browser ?? globalThis.chrome;
const DEMO_DEFAULT = { devConsole: false, aggregateCoverage: true, lws: true };

let lastSeenRunAt = null;

async function init() {
  // Tell the background script which tab is the demo (some browsers hide extension URLs in tab info).
  try {
    const me = await ext.tabs.getCurrent();
    if (me && me.id !== undefined) {
      const { demoTabs = [] } = await ext.storage.local.get('demoTabs');
      await ext.storage.local.set({ demoTabs: [...demoTabs.filter((id) => id !== me.id), me.id].slice(-10) });
    }
  } catch (_) { /* ignore */ }

  try {
    const cmd = (await ext.commands.getAll()).find((c) => c.name === 'run-sf-dev-toggles');
    if (cmd && cmd.shortcut) document.getElementById('shortcut').textContent = cmd.shortcut;
  } catch (_) { /* ignore */ }

  const { demoOrg, lastRun } = await ext.storage.local.get(['demoOrg', 'lastRun']);
  render(demoOrg || DEMO_DEFAULT, false);
  if (lastRun && lastRun.demo) renderLog(lastRun);
  lastSeenRunAt = lastRun ? lastRun.at : null;

  document.getElementById('reset').addEventListener('click', async () => {
    await ext.storage.local.set({ demoOrg: { ...DEMO_DEFAULT } });
    hideToast();
  });

  ext.storage.onChanged.addListener((changes) => {
    if (changes.demoOrg) render(changes.demoOrg.newValue || DEMO_DEFAULT, true);
    if (changes.lastRun && changes.lastRun.newValue && changes.lastRun.newValue.demo) {
      const run = changes.lastRun.newValue;
      renderLog(run);
      if (run.status === 'running' && run.at !== lastSeenRunAt) showToast('Applying developer settings\u2026', 'info');
      if (run.status !== 'running') {
        const summary = run.lines.map((l) => l.replace(/^\s*[\d.]+s\s+/, '')).filter((l) => /^[\u2713\u2717]/.test(l));
        showToast((run.status === 'ok' ? 'Done.\n' : 'Finished with problems.\n') + summary.join('\n'),
          run.status === 'ok' ? 'success' : 'error');
      }
      lastSeenRunAt = run.at;
    }
  });
}

function render(state, animate) {
  for (const row of document.querySelectorAll('.row')) {
    const on = !!state[row.dataset.key];
    if (animate && row.classList.contains('on') !== on) {
      row.classList.remove('flash');
      void row.offsetWidth;
      row.classList.add('flash');
    }
    row.classList.toggle('on', on);
    row.querySelector('.state').textContent = on ? 'Active' : 'Inactive';
  }
}

function renderLog(run) {
  document.getElementById('log').textContent = run.lines.join('\n');
}

let toastTimer = null;
function showToast(message, kind) {
  const el = document.getElementById('toast');
  el.className = kind;
  el.textContent = 'DevFlip: ' + message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, kind === 'info' ? 60000 : 10000);
}
function hideToast() {
  document.getElementById('toast').hidden = true;
}

init();
