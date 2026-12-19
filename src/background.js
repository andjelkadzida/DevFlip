/*
 * DevFlip - background script.
 * Chrome/Edge/Brave/Opera load this as an MV3 service worker; Firefox and
 * Safari load it as a background script (lib.js is listed first there).
 *
 * How the pieces fit (design patterns in brackets):
 *
 *   commands / popup --> runOnTab(tab)
 *                          |  picks a run type                       [Factory]
 *                          v
 *   Run.start()  busy guard -> execute() -> finish                   [Template Method]
 *     |  SalesforceRun                    DemoRun
 *     |    SalesforceGateway.connect()      new DemoGateway()        [Strategy: OrgGateway]
 *     |      SalesforceSession, MetadataApi, SetupPageAutomation     [Facade]
 *     v
 *   applySettings(gateway, options, report)
 *     loops over SETTINGS; knows nothing about Salesforce vs demo   [Strategy registry]
 *
 *   RunReport  --> badge, run log, in-page message, notification     [Observer]
 *   Store / OrgCache / NULL_CACHE                                    [Repository, Null Object]
 *   BrowserAdapter: chrome.* vs browser.*, Safari gaps               [Adapter]
 *
 * To add a fourth org setting, add one entry to SETTINGS: the real run, the demo,
 * the "already set" check, the deploy and the result lines all pick it up.
 */
/* global SFDT */
'use strict';

if (typeof SFDT === 'undefined' && typeof importScripts === 'function') {
  importScripts('lib.js');
}

const ext = globalThis.browser ?? globalThis.chrome;

const CONFIG = Object.freeze({
  uiTimeoutMs: 30000,        // give up on the Setup page after this
  uiNoLabelMs: 20000,        // ...or sooner if the setting never appears
  uiNoControlMs: 5000,       // ...or if the setting appears but no control can be operated
  deployTimeoutMs: 180000,
  deployPollMs: [300, 500, 700, 1000],
  badgeResetMs: 8000,
  colors: Object.freeze({ busy: '#0176d3', ok: '#2e844a', error: '#ba0517' }),
});

const OK = '\u2713';
const FAIL = '\u2717';
const ARROW = '\u2192';
const ELLIPSIS = '\u2026';
const onOff = (value) => (value ? 'on' : 'off');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ==================================================================== */
/* Settings registry                                       [Strategy]   */
/* Each entry says what to change and how it's stored in the Metadata   */
/* API. The pipeline and the demo work from this list alone.            */
/* ==================================================================== */

const SETTINGS = Object.freeze([
  Object.freeze({
    key: 'aggregateCoverage',
    option: 'disableAggregateCoverage',
    label: '"Store Only Aggregated Code Coverage"',
    target: false,
    metadata: Object.freeze({
      type: 'ApexSettings',
      fullName: 'Apex',
      field: 'enableAggregateCodeCoverageOnly',
      xml: (v) => `  <enableAggregateCodeCoverageOnly>${v}</enableAggregateCodeCoverageOnly>`,
    }),
  }),
  Object.freeze({
    key: 'lws',
    option: 'disableLws',
    label: 'Lightning Web Security',
    target: false,
    metadata: Object.freeze({
      type: 'SecuritySettings',
      fullName: 'Security',
      field: 'lockerServiceNext',
      xml: (v) => `  <sessionSettings>\n    <lockerServiceNext>${v}</lockerServiceNext>\n  </sessionSettings>`,
    }),
  }),
]);

// Developer Console has no documented Metadata API field, so it gets its own flow
// (metadata if the org exposes a field, otherwise the Setup page).
const DEV_CONSOLE = Object.freeze({ key: 'devConsole', option: 'enableDevConsole', label: 'Developer Console', target: true });

// Popup options: every setting is on by default, derived from the registry.
const DEFAULT_OPTIONS = Object.freeze(Object.fromEntries([DEV_CONSOLE, ...SETTINGS].map((s) => [s.option, true])));

/** A pending change, in the shape SFDT.buildSettingsPackage() expects. */
function changeFor(setting) {
  const { metadata: m, target } = setting;
  return {
    key: setting.key,
    name: setting.label,
    value: target,
    label: `${setting.label} ${ARROW} ${onOff(target)}`,
    settingsName: m.fullName,
    xml: m.xml(target),
  };
}

/** Developer Console as a metadata setting, for orgs whose Metadata API has a field for it. */
function devConsoleSetting(field) {
  return {
    ...DEV_CONSOLE,
    metadata: {
      type: field.type,
      fullName: field.type.replace(/Settings$/, ''),
      field: field.field,
      xml: (v) => `  <${field.field}>${v}</${field.field}>`,
    },
  };
}

const skipped = (setting) => `${setting.label} already ${onOff(setting.target)}, skipped`;

/* ==================================================================== */
/* Browser adapter                                         [Adapter]    */
/* One place for chrome.* / browser.* differences and missing APIs.     */
/* ==================================================================== */

class BrowserAdapter {
  constructor(api) {
    this.api = api;
  }

  async activeTab() {
    const [tab] = await this.api.tabs.query({ active: true, lastFocusedWindow: true });
    return tab;
  }

  extensionUrl(path) {
    return this.api.runtime.getURL(path);
  }

  hasHostAccess() {
    return this.api.permissions.contains({ origins: ['https://*.salesforce.com/*'] });
  }

  /** Firefox containers expose cookieStoreId on the tab; Chrome lists stores with their tabs. */
  async cookieStoreId(tab) {
    if (tab.cookieStoreId) return tab.cookieStoreId;
    if (!this.api.cookies.getAllCookieStores) return undefined;
    const stores = await this.api.cookies.getAllCookieStores();
    const store = stores.find((s) => (s.tabIds || []).includes(tab.id));
    return store ? store.id : undefined;
  }

  getCookie(url, name, storeId) {
    return this.api.cookies.get(storeId ? { url, name, storeId } : { url, name });
  }

  getAllCookies(name, storeId) {
    return this.api.cookies.getAll(storeId ? { name, storeId } : { name });
  }

  openTab(props) { return this.api.tabs.create(props); }
  closeTab(id) { return this.api.tabs.remove(id).catch(() => {}); }
  focusTab(id) { return this.api.tabs.update(id, { active: true }).catch(() => {}); }
  async tabUrl(id) { return ((await this.api.tabs.get(id).catch(() => ({}))) || {}).url || null; }

  /** Runs a self-contained function in a tab; resolves to the per-frame results. */
  async runInTab(tabId, func, args, allFrames = false) {
    const results = await this.api.scripting.executeScript({ target: { tabId, allFrames }, func, args });
    return (results || []).map((r) => r && r.result).filter(Boolean);
  }

  setBadge(text, color) {
    try {
      this.api.action.setBadgeText({ text });
      this.api.action.setBadgeBackgroundColor({ color });
    } catch (_) { /* no toolbar badge in this context */ }
  }

  /** Safari has no notifications API, and the permission is optional elsewhere. */
  notify(title, message) {
    if (!this.api.notifications || !this.api.notifications.create) return;
    try {
      const p = this.api.notifications.create({
        type: 'basic',
        iconUrl: this.extensionUrl('icons/icon128.png'),
        title,
        message: message || title,
      });
      if (p && p.catch) p.catch(() => {});
    } catch (_) { /* ignore */ }
  }

  showPageMessage(tab, message, kind) {
    if (!tab || !tab.id) return;
    this.runInTab(tab.id, showToast, [message, kind]).catch(() => {});
  }
}

/* ==================================================================== */
/* Storage                                    [Repository, Null Object] */
/* ==================================================================== */

class Store {
  constructor(storage) {
    this.storage = storage;
    this.writes = Promise.resolve(); // serialises read-modify-write updates
  }

  async get(key) {
    return (await this.storage.get(key))[key];
  }

  set(key, value) {
    return this.storage.set({ [key]: value }).catch(() => {});
  }

  /** Read-modify-write without lost updates when several steps write at once. */
  update(key, fn) {
    this.writes = this.writes
      .then(async () => this.storage.set({ [key]: fn(await this.get(key)) }))
      .catch(() => {});
    return this.writes;
  }

  async options() {
    return { ...DEFAULT_OPTIONS, ...(await this.get('options')) };
  }

  saveRun(run) { return this.set('lastRun', run); }

  appendToLastRun(line, status) {
    return this.update('lastRun', (run) => (run ? { ...run, status, lines: [...run.lines, line] } : run));
  }

  orgCache(orgId) { return new OrgCache(this, orgId); }

  async demoTabIds() { return (await this.get('demoTabs')) || []; }
  async demoState() { return { ...DemoGateway.INITIAL_STATE, ...(await this.get('demoOrg')) }; }
  patchDemoState(patch) { return this.update('demoOrg', (cur) => ({ ...DemoGateway.INITIAL_STATE, ...cur, ...patch })); }
}

/** What DevFlip remembers per org: API version, Developer Console lookup, Setup page URL. */
class OrgCache {
  constructor(store, orgId) {
    this.store = store;
    this.key = 'org:' + orgId;
  }
  async get() { return (await this.store.get(this.key)) || {}; }
  patch(patch) { return this.store.update(this.key, (cur) => ({ ...cur, ...patch })); }
}

/** The demo remembers nothing between runs, so it can be reset and run again. */
const NULL_CACHE = Object.freeze({ get: async () => ({}), patch: async () => {} });

/* ==================================================================== */
/* Run report                                              [Observer]   */
/* Collects the log and results; observers turn them into the badge,   */
/* the popup log, the in-page message and the notification.             */
/* ==================================================================== */

class RunReport {
  constructor({ demo = false } = {}) {
    this.t0 = Date.now();
    this.at = new Date(this.t0).toISOString();
    this.demo = demo;
    this.lines = [];
    this.results = [];
    this.ok = true;
    this.observers = [];
  }

  subscribe(observer) {
    this.observers.push(observer);
    return this;
  }

  emit(event, payload) {
    for (const o of this.observers) {
      try { if (o[event]) o[event](payload, this); } catch (_) { /* one observer must not break the run */ }
    }
  }

  elapsed() { return ((Date.now() - this.t0) / 1000).toFixed(1); }
  start(message) { this.emit('started', message); }

  log(line) {
    this.lines.push(`${this.elapsed().padStart(5)}s  ${line}`);
    this.emit('logged', line);
  }

  result(ok, text) {
    this.results.push(`${ok ? OK : FAIL} ${text}`);
    if (!ok) this.ok = false;
  }

  fail(err) { this.result(false, err && err.message ? err.message : String(err)); }


  get summary() { return this.results.join('\n'); }

  snapshot(status) {
    return { at: this.at, status, lines: [...this.lines], ...(this.demo ? { demo: true } : {}) };
  }

  finish() {
    this.results.forEach((r) => this.log(r));
    this.log(`Finished in ${this.elapsed()}s`);
    this.emit('finished', { ok: this.ok, summary: this.summary });
  }
}

const Observers = {
  badge: (browser) => ({
    started: () => browser.setBadge(ELLIPSIS, CONFIG.colors.busy),
    finished: ({ ok }) => {
      browser.setBadge(ok ? 'OK' : 'ERR', ok ? CONFIG.colors.ok : CONFIG.colors.error);
      setTimeout(() => browser.setBadge('', CONFIG.colors.busy), CONFIG.badgeResetMs);
    },
  }),
  runLog: (store) => ({
    logged: (_line, report) => store.saveRun(report.snapshot('running')),
    finished: ({ ok }, report) => store.saveRun(report.snapshot(ok ? 'ok' : 'error')),
  }),
  pageMessage: (browser, tab) => ({
    started: (message) => browser.showPageMessage(tab, message, 'info'),
    finished: ({ ok, summary }) =>
      browser.showPageMessage(tab, (ok ? 'Done.\n' : 'Finished with problems.\n') + summary, ok ? 'success' : 'error'),
  }),
  notification: (browser, titles) => ({
    finished: ({ ok, summary }) => browser.notify(ok ? titles.ok : titles.error, summary),
  }),
};

/* ==================================================================== */
/* Org gateways                                  [Strategy + Facade]    */
/* applySettings() talks to an org only through this interface:         */
/*   describe()                        first log line                   */
/*   apiVersion, cache                 per-org memory (or NULL_CACHE)   */
/*   devConsoleStartMessage            log line for the Setup step      */
/*   readCurrent(settings)             -> { key: true|false|undefined } */
/*   deploy(changes, report)           apply metadata changes           */
/*   findDevConsoleField()             -> {type, field} | null          */
/*   enableDevConsoleInSetup(report, ctl) -> {ok, message, url?}        */
/* ==================================================================== */

/** The browser's existing Salesforce login, matched to the org's API host. */
class SalesforceSession {
  static async fromTab(browser, tab) {
    const url = new URL(tab.url);
    const storeId = await browser.cookieStoreId(tab);
    const current = await browser.getCookie(url.origin, 'sid', storeId);

    // 1. Work out the org's API host from the page address and read its login cookie directly.
    //    This also covers Setup and Lightning domains that carry no API cookie of their own,
    //    e.g. *.trailblaze.my.salesforce-setup.com.
    const apiHost = SFDT.apiHostFromUiHost(url.hostname);
    if (apiHost) {
      const apiCookie = await browser.getCookie(`https://${apiHost}`, 'sid', storeId);
      const orgId = apiCookie && SFDT.orgIdFromSid(apiCookie.value);
      const sameOrg = !current || SFDT.orgIdFromSid(current.value) === orgId;
      if (orgId && sameOrg) return { host: apiHost, sid: apiCookie.value, orgId, uiOrigin: url.origin };
    }

    // 2. Fall back to matching any API cookie of the same org.
    if (!current) {
      throw new Error('No Salesforce session found for this org. Log in to the org in this browser, then retry.');
    }
    const session = SFDT.pickApiSession(url.hostname, current.value, await browser.getAllCookies('sid', storeId));
    if (!session) {
      throw new Error('Could not find the API session for this org. Open any Salesforce page of the org (e.g. Setup) once and retry.');
    }
    return { ...session, uiOrigin: url.origin };
  }
}

/** REST + Metadata (SOAP) API calls for one org.                       [Facade] */
class MetadataApi {
  constructor(session, apiVersion) {
    this.session = session;
    this.apiVersion = apiVersion;
  }

  static async latestVersion(session) {
    const res = await fetch(`https://${session.host}/services/data/`, {
      headers: { Authorization: 'Bearer ' + session.sid, Accept: 'application/json' },
      credentials: 'omit',
    });
    if (res.status === 401) throw new Error('Salesforce session expired or API access is blocked for this session. Reload the org tab and retry.');
    if (!res.ok) throw new Error(`Could not reach the Salesforce API (HTTP ${res.status}).`);
    const versions = await res.json();
    return versions[versions.length - 1].version;
  }

  async call(body) {
    const res = await fetch(`https://${this.session.host}/services/Soap/m/${this.apiVersion}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: '""' },
      body: SFDT.soapEnvelope(this.session.sid, body),
      credentials: 'omit',
    });
    const doc = SFDT.parseXml(await res.text());
    const fault = SFDT.textOf(doc, 'faultstring');
    if (fault) throw new Error('Metadata API: ' + fault);
    if (!res.ok) throw new Error(`Metadata API HTTP ${res.status}`);
    return doc;
  }

  /** Current value of one boolean settings field; undefined if it can't be read. */
  async readBoolean({ type, fullName, field }) {
    const doc = await this.call(SFDT.soapBodies.readMetadata(type, [fullName]));
    const v = SFDT.textOf(doc, field);
    return v === null ? undefined : v === 'true';
  }

  /**
   * Winter '27 added an "Enable Developer Console" switch (Setup -> Web Console).
   * Its Metadata API field isn't documented yet, so look for it at runtime: a settings
   * type about the web/developer console with a boolean field mentioning the Developer Console.
   */
  async findDevConsoleField() {
    const desc = await this.call(SFDT.soapBodies.describeMetadata(this.apiVersion));
    const types = SFDT.findAll(desc, 'metadataObjects')
      .map((o) => SFDT.childText(o, 'xmlName'))
      .filter((n) => n && /Settings$/.test(n));

    const candidates = types.filter((n) => /(WebConsole|DeveloperConsole|DevConsole|Ide)Settings$/i.test(n));
    for (const fallback of ['ApexSettings', 'UserInterfaceSettings', 'LightningExperienceSettings']) {
      if (types.includes(fallback) && !candidates.includes(fallback)) candidates.push(fallback);
    }

    const described = await Promise.all(candidates.map((type) =>
      this.call(SFDT.soapBodies.describeValueType(type)).then((vt) => ({ type, vt }), () => ({ type, vt: null }))));
    for (const { type, vt } of described) {
      if (!vt) continue;
      for (const f of SFDT.findAll(vt, 'valueTypeFields')) {
        const name = SFDT.childText(f, 'name');
        const soapType = SFDT.childText(f, 'soapType') || '';
        if (name && /developer_?console|devconsole/i.test(name) && /boolean/i.test(soapType) && !/disable|hide/i.test(name)) {
          return { type, field: name };
        }
      }
    }
    return null;
  }

  /** Settings deploys are partial: fields that aren't in the package stay as they are. */
  async deploy(changes, log) {
    const files = SFDT.buildSettingsPackage(MetadataApi.mergeBySettings(changes), this.apiVersion);
    const started = await this.call(SFDT.soapBodies.deploy(SFDT.bytesToBase64(SFDT.makeZip(files))));
    const id = SFDT.textOf(started, 'id');
    if (!id) throw new Error('Deploy did not start.');

    const deadline = Date.now() + CONFIG.deployTimeoutMs;
    let lastStatus = '';
    for (let i = 0; Date.now() < deadline; i++) {
      await sleep(CONFIG.deployPollMs[Math.min(i, CONFIG.deployPollMs.length - 1)]);
      const result = SFDT.find(await this.call(SFDT.soapBodies.checkDeployStatus(id)), 'result');
      const status = SFDT.childText(result, 'status');
      if (status !== lastStatus) { log(`Deploy ${id}: ${status}`); lastStatus = status; }
      if (SFDT.childText(result, 'done') !== 'true') continue;
      if (SFDT.childText(result, 'success') === 'true' || status === 'Succeeded') return;

      const problems = SFDT.findAll(result, 'componentFailures')
        .map((f) => `${SFDT.childText(f, 'fullName') || ''}: ${SFDT.childText(f, 'problem') || ''}`.trim());
      throw new Error('Deploy failed \u2013 ' + (problems.join('; ') || SFDT.childText(result, 'errorMessage') || status));
    }
    throw new Error(`Deploy timed out; check Setup ${ARROW} Deployment Status.`);
  }

  /** One settings file per settings type, even when several fields of it change. */
  static mergeBySettings(changes) {
    const merged = new Map();
    for (const c of changes) {
      const prev = merged.get(c.settingsName);
      merged.set(c.settingsName, prev ? { ...prev, xml: prev.xml + '\n' + c.xml } : { ...c });
    }
    return [...merged.values()];
  }
}

/** Switches on "Enable Developer Console" in Setup, in a background tab. */
class SetupPageAutomation {
  constructor({ browser, store, cache, session, originTab }) {
    Object.assign(this, { browser, store, cache, session, originTab });
  }

  /**
   * First run in an org: Setup Home (always exists) + Quick Find to reach Web Console.
   * Later runs: the remembered page. Returns {ok, message, url} where url is the page to
   * remember ('' = forget, null = leave as is).
   */
  async enable(cachedUrl, log, ctl = {}) {
    const { browser, session, originTab } = this;
    // Use the Lightning origin when the user is on one; *.my.salesforce.com redirects to it otherwise.
    const origin = /lightning\.force\.|salesforce-setup\./.test(session.uiOrigin) ? session.uiOrigin : `https://${session.host}`;
    const tab = await browser.openTab({
      url: cachedUrl || origin + '/lightning/setup/SetupOneHome/home',
      active: false,
      windowId: originTab.windowId,
      index: originTab.index + 1,
    });

    const t0 = Date.now();
    const s = { actions: 0, saves: 0, lastActionAt: 0, seenOff: 0, lastQuickFindAt: 0, foundUrl: null, labelAt: 0, noControlAt: 0, diag: '' };
    const close = () => browser.closeTab(tab.id);

    let failure = null;
    try {
      while (Date.now() - t0 < CONFIG.uiTimeoutMs) {
        await sleep(250);
        if (ctl.cancelled) {
          await close();
          return { ok: true, message: 'Developer Console handled via metadata', url: null };
        }
        if (!s.labelAt && Date.now() - t0 > CONFIG.uiNoLabelMs) break;
        if (s.noControlAt && Date.now() - s.noControlAt > CONFIG.uiNoControlMs) break;

        const quickFind = !s.labelAt && (!cachedUrl || Date.now() - t0 > 8000) && Date.now() - s.lastQuickFindAt > 2000;
        if (quickFind) s.lastQuickFindAt = Date.now();
        // Act only once the setting has rendered twice (data loaded); a few actions at most.
        const allowClick = s.seenOff >= 2 && s.actions < 4 && Date.now() - s.lastActionAt > 800;
        const args = { quickFind, allowClick, confirmDialogs: s.actions > 0, allowSave: s.saves < 2 };

        let found;
        try {
          found = await browser.runInTab(tab.id, devConsoleUiStep, [args], true);
        } catch (_) {
          continue; // page still loading / navigating
        }
        const error = found.map((r) => r.error).find(Boolean);
        const order = ['confirming', 'saving', 'editing', 'opening', 'clicked', 'on', 'off', 'nocontrol'];
        const status = order.find((st) => found.some((r) => r.status === st)) || 'none';
        const diag = found.map((r) => r.diag).find(Boolean);

        if (status !== 'none' && !s.labelAt) {
          s.labelAt = Date.now();
          s.foundUrl = await browser.tabUrl(tab.id);
        }
        if (s.actions && error) { failure = 'Salesforce reported: ' + error; break; }
        if (status === 'nocontrol') {
          s.noControlAt = s.noControlAt || Date.now();
          s.diag = diag || s.diag;
          continue;
        }
        s.noControlAt = 0;
        if (status === 'confirming') continue;
        if (status === 'saving') { s.saves++; continue; }
        if (status === 'clicked' || status === 'opening' || status === 'editing') {
          s.actions++;
          s.lastActionAt = Date.now();
          if (status === 'editing') s.seenOff = 0; // wait for the edit form to render
          continue;
        }
        if (status === 'off') { s.seenOff++; continue; }
        if (status === 'on') {
          if (!s.actions) {
            await close();
            return { ok: true, message: skipped(DEV_CONSOLE), url: s.foundUrl };
          }
          // Report success now; keep the tab a few seconds so the save completes, and
          // speak up if Salesforce shows an error meanwhile.
          this.watchForSaveError(tab.id);
          return { ok: true, message: `Developer Console ${ARROW} on (refresh your org tabs to see it in the gear menu)`, url: s.foundUrl };
        }
      }
    } catch (e) {
      failure = 'UI automation error: ' + e.message;
    }

    if (failure) log(failure);
    else if (!s.labelAt) log('The "Enable Developer Console" setting did not appear in Setup');
    else log("Found the setting but couldn't operate its control" + (s.diag ? `: ${s.diag}` : ''));
    await close();
    const where = `Setup ${ARROW} Web Console`;
    return {
      ok: false,
      message: failure ? `Developer Console: couldn't switch it on (${failure}). Set it in ${where}.`
        : !s.labelAt ? `Developer Console: couldn't find the setting in ${where}.`
        : `Developer Console: couldn't read or change the setting automatically. Check it in ${where}.`,
      url: s.labelAt ? s.foundUrl : '', // forget a remembered address that didn't work
    };
  }

  async watchForSaveError(tabId) {
    const { browser, store, cache } = this;
    const until = Date.now() + 4000;
    while (Date.now() < until) {
      await sleep(400);
      const found = await browser.runInTab(tabId, devConsoleUiStep, [{ quickFind: false, allowClick: false, confirmDialogs: true, allowSave: false }], true)
        .catch(() => []);
      const error = found.map((r) => r.error).find(Boolean);
      if (error || found.some((r) => r.status === 'off')) {
        await browser.closeTab(tabId);
        cache.patch({ devConsoleOn: false });
        browser.notify('Developer Console: not saved', error ? 'Salesforce reported: ' + error : `The setting went back to Inactive. Set it in Setup ${ARROW} Web Console.`);
        store.appendToLastRun(`${FAIL} Developer Console change was not saved: ${error || 'switch reverted'}`, 'error');
        return;
      }
    }
    await browser.closeTab(tabId);
  }
}

class SalesforceGateway {
  /** Connects to the org open in `tab`, reusing the browser's login.            [Factory] */
  static async connect({ browser, store, tab }) {
    const session = await SalesforceSession.fromTab(browser, tab);
    const cache = store.orgCache(session.orgId);
    const cached = await cache.get();

    // API version: use the remembered one right away and refresh it in the background.
    const fresh = MetadataApi.latestVersion(session).then((v) => { cache.patch({ apiVersion: v }); return v; });
    let apiVersion = cached.apiVersion;
    if (apiVersion) fresh.catch(() => {});
    else apiVersion = await fresh;

    return new SalesforceGateway({ browser, store, tab, session, cache, apiVersion });
  }

  constructor({ browser, store, tab, session, cache, apiVersion }) {
    this.session = session;
    this.cache = cache;
    this.apiVersion = apiVersion;
    this.api = new MetadataApi(session, apiVersion);
    this.setup = new SetupPageAutomation({ browser, store, cache, session, originTab: tab });
    this.devConsoleStartMessage = `Developer Console: switching it on in Setup ${ARROW} Web Console${ELLIPSIS}`;
  }

  describe() {
    return `Org ${this.session.orgId} via ${this.session.host}, API ${this.apiVersion}`;
  }

  async readCurrent(settings) {
    const values = await Promise.all(settings.map((s) => this.api.readBoolean(s.metadata).catch(() => undefined)));
    return Object.fromEntries(settings.map((s, i) => [s.key, values[i]]));
  }

  deploy(changes, report) {
    return this.api.deploy(changes, (line) => report.log(line));
  }

  findDevConsoleField() {
    return this.api.findDevConsoleField();
  }

  async enableDevConsoleInSetup(report, ctl) {
    const { devConsoleUrl } = await this.cache.get();
    return this.setup.enable(devConsoleUrl, (line) => report.log(line), ctl);
  }
}

/** A simulated org kept in extension storage. Never touches the network. */
class DemoGateway {
  static INITIAL_STATE = Object.freeze({ devConsole: false, aggregateCoverage: true, lws: true });

  constructor(store) {
    this.store = store;
    this.cache = NULL_CACHE;
    this.apiVersion = undefined;
    this.devConsoleStartMessage = `Developer Console: switching it on${ELLIPSIS}`;
  }

  describe() {
    return 'Demo org (simulated, no Salesforce connection)';
  }

  async readCurrent(settings) {
    await sleep(300);
    const state = await this.store.demoState();
    return Object.fromEntries(settings.map((s) => [s.key, state[s.key]]));
  }

  async deploy(changes, report) {
    await sleep(900);
    await this.store.patchDemoState(Object.fromEntries(changes.map((c) => [c.key, c.value])));
    report.log('Deploy: Succeeded');
  }

  async findDevConsoleField() {
    return null;
  }

  async enableDevConsoleInSetup() {
    if ((await this.store.demoState()).devConsole) return { ok: true, message: skipped(DEV_CONSOLE) };
    await sleep(700);
    await this.store.patchDemoState({ devConsole: true });
    return { ok: true, message: `Developer Console ${ARROW} on` };
  }
}

/* ==================================================================== */
/* The pipeline: same steps for a real org and the demo                 */
/* ==================================================================== */

async function applySettings(gateway, opts, report) {
  report.log(gateway.describe());
  const cache = gateway.cache;
  const cached = await cache.get();
  const wanted = SETTINGS.filter((s) => opts[s.option]);
  const wantDevConsole = !!opts[DEV_CONSOLE.option];

  // Every run checks each setting's current value and changes only what isn't in place.
  // One result line per setting, in the popup's order (Developer Console first).
  const outcomes = new Map();
  const outcome = (key, ok, text) => outcomes.set(key, [ok, text]);

  // Developer Console: through the Metadata API when this org has a field for it (looked up
  // once per API version), otherwise on the Setup page.
  const devFieldFresh = cached.devFieldVersion === gateway.apiVersion && 'devField' in cached;
  const knownField = wantDevConsole && devFieldFresh ? cached.devField : null;
  // Without a metadata field, the only way to see the setting is the Setup page in a tab.
  // Once a check there has shown it on, later runs trust that and don't open the tab.
  const rememberedOn = !!cached.devConsoleOn;

  let uiTask = null;
  const uiCtl = { cancelled: false };
  const startUi = () => {
    report.log(gateway.devConsoleStartMessage);
    uiTask = gateway.enableDevConsoleInSetup(report, uiCtl);
  };
  // The Setup page is the slow part, so start it right away, alongside everything else.
  if (wantDevConsole && !knownField && !rememberedOn) startUi();

  // Read the current values (the Developer Console field too, when known) and, the first
  // time in an org, look for a Developer Console metadata field.
  const toRead = knownField ? [...wanted, devConsoleSetting(knownField)] : wanted;
  const [current, devField] = await Promise.all([
    gateway.readCurrent(toRead).catch(() => ({})),
    !wantDevConsole ? null
      : devFieldFresh ? cached.devField
      : gateway.findDevConsoleField()
          .then((f) => { cache.patch({ devField: f, devFieldVersion: gateway.apiVersion }); return f; })
          .catch(() => null),
  ]);

  const changes = [];
  if (wantDevConsole && devField) {
    if (uiTask) { uiCtl.cancelled = true; uiTask = null; } // metadata can do it after all
    const setting = devConsoleSetting(devField);
    const isOn = knownField ? current[setting.key] : (await gateway.readCurrent([setting]).catch(() => ({})))[setting.key];
    if (isOn === setting.target) {
      outcome(setting.key, true, skipped(setting));
      cache.patch({ devConsoleOn: true });
    }
    else {
      report.log(`Developer Console field in metadata: ${devField.type}.${devField.field}`);
      changes.push(changeFor(setting));
    }
  } else if (wantDevConsole && rememberedOn) {
    report.log('Developer Console: on at the last check in Setup, so no Setup tab this time');
    outcome(DEV_CONSOLE.key, true, skipped(DEV_CONSOLE));
  } else if (wantDevConsole && !uiTask) {
    startUi();
  }
  for (const setting of wanted) {
    if (current[setting.key] === setting.target) outcome(setting.key, true, skipped(setting));
    else changes.push(changeFor(setting));
  }

  let deployTask = null;
  if (changes.length) {
    report.log('Deploying: ' + changes.map((c) => c.label).join('; '));
    deployTask = gateway.deploy(changes, report);
  }

  const [deployed, ui] = await Promise.allSettled([deployTask, uiTask]);
  if (deployTask) {
    for (const c of changes) {
      if (deployed.status === 'fulfilled') {
        outcome(c.key, true, c.label);
        if (c.key === DEV_CONSOLE.key) cache.patch({ devConsoleOn: true });
      }
      else outcome(c.key, false, `${c.name}: ${deployed.reason && deployed.reason.message ? deployed.reason.message : deployed.reason}`);
    }
  }
  if (uiTask) {
    const r = ui.status === 'fulfilled' ? ui.value : { ok: false, message: `Developer Console: ${ui.reason.message}` };
    // Remember the Setup page (makes the next check quicker); forget one that didn't work.
    if (r.url !== null && r.url !== undefined) cache.patch({ devConsoleUrl: r.url || undefined });
    outcome(DEV_CONSOLE.key, r.ok, r.message);
    cache.patch({ devConsoleOn: !!r.ok });
  }

  for (const setting of [DEV_CONSOLE, ...SETTINGS]) {
    const o = outcomes.get(setting.key);
    if (o) report.result(o[0], o[1]);
  }
}

/* ==================================================================== */
/* Runs                                                [Template Method] */
/* ==================================================================== */

class Run {
  static active = false; // one run at a time, real or demo

  constructor({ browser, store, tab }) {
    Object.assign(this, { browser, store, tab });
  }

  /** The fixed skeleton; subclasses fill in observers(), startMessage and execute(). */
  async start() {
    if (Run.active) return this.onBusy();
    Run.active = true;
    const report = new RunReport({ demo: this.isDemo });
    this.observers().forEach((o) => report.subscribe(o));
    report.start(this.startMessage);
    try {
      await this.execute(report);
    } catch (err) {
      report.fail(err);
    } finally {
      Run.active = false;
    }
    report.finish();
    return report;
  }

  onBusy() {}
}

class SalesforceRun extends Run {
  get isDemo() { return false; }
  get startMessage() { return `Applying Salesforce developer settings${ELLIPSIS}`; }

  observers() {
    const { browser, store, tab } = this;
    return [
      Observers.badge(browser),
      Observers.runLog(store),
      Observers.pageMessage(browser, tab),
      Observers.notification(browser, { ok: 'Salesforce settings applied', error: 'Salesforce settings: problem' }),
    ];
  }

  onBusy() {
    this.browser.showPageMessage(this.tab, `Already running \u2013 please wait${ELLIPSIS}`, 'info');
  }

  async execute(report) {
    const { browser, store, tab } = this;
    const url = new URL(tab.url || 'about:blank');
    if (!SFDT.isSalesforceUiHost(url.hostname)) {
      throw new Error('Switch to a tab with your Salesforce org open, then press the shortcut again. ' +
        'To try DevFlip without an org, click the toolbar button and choose "Try the demo".');
    }
    const [opts, hasAccess] = await Promise.all([store.options(), browser.hasHostAccess()]);
    if (!hasAccess) {
      throw new Error('The extension has no access to Salesforce sites yet. Open its popup and click "Grant access".');
    }
    const gateway = await SalesforceGateway.connect({ browser, store, tab });
    await applySettings(gateway, opts, report);
  }
}

class DemoRun extends Run {
  get isDemo() { return true; }
  get startMessage() { return `Applying developer settings${ELLIPSIS}`; }

  // The demo page is an extension page: it shows its own message from the run log.
  observers() {
    const { browser, store } = this;
    return [
      Observers.badge(browser),
      Observers.runLog(store),
      Observers.notification(browser, { ok: 'Demo: settings applied', error: 'Demo: problem' }),
    ];
  }

  async execute(report) {
    await applySettings(new DemoGateway(this.store), await this.store.options(), report);
  }
}

/* ==================================================================== */
/* Wiring                                                               */
/* ==================================================================== */

const browserAdapter = new BrowserAdapter(ext);
const store = new Store(ext.storage.local);

async function isDemoTab(tab) {
  if (!tab) return false;
  if (tab.url && tab.url.startsWith(browserAdapter.extensionUrl('demo.html'))) return true;
  return (await store.demoTabIds()).includes(tab.id);
}

/** Entry point for the keyboard shortcut and the popup's "Run" button.       [Factory] */
async function runOnTab(tab) {
  if (!tab || !tab.id) tab = await browserAdapter.activeTab();
  const RunType = (await isDemoTab(tab)) ? DemoRun : SalesforceRun;
  return new RunType({ browser: browserAdapter, store, tab }).start();
}

ext.commands.onCommand.addListener((command, tab) => {
  if (command === 'run-sf-dev-toggles') return runOnTab(tab);
});

ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'run') {
    browserAdapter.activeTab().then((tab) => runOnTab(tab));
    sendResponse({ ok: true });
  }
  return false;
});

// Open the demo on first install, so people (and app reviewers) can try DevFlip without an org.
ext.runtime.onInstalled.addListener((details) => {
  if (details && details.reason === 'install') {
    browserAdapter.openTab({ url: browserAdapter.extensionUrl('demo.html') }).catch(() => {});
  }
});

/* ==================================================================== */
/* Functions injected into Salesforce pages (must stay self-contained)  */
/* ==================================================================== */

/**
 * Injected into every frame of the Setup tab. Must be self-contained.
 *
 * Finds "Enable Developer Console" and turns it on, whatever kind of control Setup uses:
 * an on/off switch or checkbox, a dropdown (<select>), a Lightning combobox, radio buttons,
 * or a read-only value with an Edit button (then Save).
 *
 * Returns {status, error?, diag?}:
 *   'on' | 'off'                   current value
 *   'clicked' | 'opening' | 'editing' | 'saving' | 'confirming'   an action was taken
 *   'nocontrol'                    label found, but no control DevFlip can read (diag describes it)
 *   'none'                         label not on this frame (yet)
 */
function devConsoleUiStep({ quickFind, allowClick, confirmDialogs, allowSave }) {
  const LABEL_RE = /^enable developer console\b/i;
  const ON_RE = /^(active|enabled?|on|true|yes)$/i;
  const OFF_RE = /^(inactive|disabled?|off|false|no)$/i;
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

  function shadowOf(el) {
    try {
      const c = globalThis.chrome || globalThis.browser;
      if (c && c.dom && c.dom.openOrClosedShadowRoot) return c.dom.openOrClosedShadowRoot(el);
    } catch (_) { /* ignore */ }
    return el.openOrClosedShadowRoot || el.shadowRoot || null; // Firefox exposes the former to extensions
  }

  function allElements(root, out = []) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode;
    while (n) {
      if (n.nodeType === 1) {
        out.push(n);
        const sr = shadowOf(n);
        if (sr) allElements(sr, out);
      }
      n = walker.nextNode();
    }
    return out;
  }

  function parentAcrossShadow(el) {
    if (el.parentElement) return el.parentElement;
    const r = el.getRootNode && el.getRootNode();
    return r && r.host ? r.host : null;
  }

  function visible(el) {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return !r || r.width > 0 || r.height > 0;
  }

  const role = (el) => (el.getAttribute && el.getAttribute('role')) || '';
  const isToggle = (el) =>
    (el.tagName === 'INPUT' && el.type === 'checkbox') || role(el) === 'switch' ||
    (el.tagName === 'BUTTON' && (el.hasAttribute('aria-pressed') || el.hasAttribute('aria-checked')) && role(el) !== 'radio');
  const isSelect = (el) => el.tagName === 'SELECT';
  const isCombobox = (el) => role(el) === 'combobox' && el.tagName !== 'SELECT';
  const isRadio = (el) => (el.tagName === 'INPUT' && el.type === 'radio') || role(el) === 'radio';
  const kindOf = (el) => (isToggle(el) ? 'toggle' : isSelect(el) ? 'select' : isCombobox(el) ? 'combobox' : isRadio(el) ? 'radio' : null);

  // Which "Enable ..." label does this control belong to? Walk up until some text says "Enable".
  function ownLabelText(el) {
    let n = el;
    for (let i = 0; i < 10 && n; i++) {
      const aria = norm(n.getAttribute && n.getAttribute('aria-label'));
      if (/enable /i.test(aria)) return aria;
      const t = norm(n.textContent);
      if (/enable /i.test(t)) return t;
      n = parentAcrossShadow(n);
    }
    return '';
  }

  // Text that names a radio option or shows a combobox value.
  function textFor(el) {
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const root = el.getRootNode();
      const t = labelledBy.split(/\s+/).map((id) => root.getElementById && root.getElementById(id)).filter(Boolean).map((x) => norm(x.textContent)).join(' ');
      if (t) return t;
    }
    if (el.labels && el.labels.length) return norm(el.labels[0].textContent);
    if (el.tagName === 'INPUT') return norm(el.value || el.getAttribute('aria-label') || '');
    return norm(el.getAttribute('data-value') || el.textContent || el.getAttribute('aria-label') || '');
  }

  function clickable(root, words) {
    const btns = allElements(root).filter(
      (b) => (b.tagName === 'BUTTON' || role(b) === 'button' || (b.tagName === 'INPUT' && /^(button|submit)$/i.test(b.type))) && !b.disabled && visible(b)
    );
    for (const w of words) {
      const b = btns.find((x) => (norm(x.textContent) || norm(x.value)).toLowerCase() === w);
      if (b) return b;
    }
    return null;
  }

  // Nearest button with this text, searching outward from the label.
  function nearbyButton(label, words) {
    let n = label;
    for (let i = 0; i < 12 && n; i++) {
      const b = clickable(n, words);
      if (b) return b;
      n = parentAcrossShadow(n);
    }
    return clickable(document, words);
  }

  function describe(label) {
    const parts = [];
    let n = label;
    for (let i = 0; i < 3 && n; i++) n = parentAcrossShadow(n) || n;
    const near = n ? allElements(n).filter((e) => /^(INPUT|SELECT|BUTTON|A)$/.test(e.tagName) || role(e)) : [];
    for (const e of near.slice(0, 8)) {
      parts.push(`${e.tagName.toLowerCase()}${role(e) ? '[role=' + role(e) + ']' : ''}${e.type ? '[type=' + e.type + ']' : ''} "${norm(e.textContent || e.value).slice(0, 24)}"`);
    }
    return `row "${norm(n && n.textContent).slice(0, 90)}"; controls: ${parts.join(', ') || 'none'}`;
  }

  const els = allElements(document);

  // A confirmation dialog after our action?
  if (confirmDialogs) {
    const dialog = els.find((e) => /^(dialog|alertdialog)$/.test(role(e)) && visible(e) && /developer console/i.test(e.textContent || ''));
    const confirm = dialog && clickable(dialog, ['enable', 'activate', 'confirm', 'turn on', 'ok', 'save', 'continue', 'yes']);
    if (confirm) {
      confirm.click();
      return { status: 'confirming' };
    }
  }

  // Error toast / alert shown by Setup after a save?
  const errorEl = els.find((e) => {
    const cls = typeof e.className === 'string' ? e.className : '';
    const isToast = role(e) === 'alert' || /slds-notify_toast|forceToastMessage|errorMsg|message error/.test(cls);
    return isToast && visible(e) && (/slds-theme_error/.test(cls) || /\berror\b|couldn.t|could not|failed/i.test(e.textContent || ''));
  });
  const error = errorEl ? norm(errorEl.textContent).slice(0, 200) : undefined;

  // Deepest element whose text starts with "Enable Developer Console".
  const labels = els.filter((e) => {
    const t = norm(e.textContent);
    return LABEL_RE.test(t) && t.length < 80;
  });
  const label = labels.find((l) => !labels.some((o) => o !== l && l.contains(o))) || labels[0];

  if (!label) {
    if (quickFind && window.top === window) {
      const isSetupLink = (e) => e.tagName === 'A' && norm(e.textContent).toLowerCase() === 'web console' &&
        /\/lightning\/setup\/(?!SetupOneHome)/.test(e.getAttribute('href') || '');
      const link = els.find(isSetupLink);
      if (link) { link.click(); return { status: 'none', error }; }
      const qf = els.find((e) => e.tagName === 'INPUT' && /quick find/i.test(e.getAttribute('placeholder') || ''));
      if (qf) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        qf.focus();
        setter.call(qf, 'Web Console');
        for (const type of ['input', 'change', 'keyup']) qf.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
        setTimeout(() => {
          const again = allElements(document).find(isSetupLink);
          if (again) again.click();
        }, 1500);
      }
    }
    return { status: 'none', error };
  }

  // The controls around the label that belong to it (not "Enable Web Console").
  let controls = [];
  let node = label;
  for (let i = 0; i < 10 && node && !controls.length; i++) {
    controls = allElements(node).filter((c) => kindOf(c) && LABEL_RE.test(ownLabelText(c)));
    node = parentAcrossShadow(node);
  }
  const fire = (el) => { for (const t of ['input', 'change']) el.dispatchEvent(new Event(t, { bubbles: true, composed: true })); };
  const result = (status) => ({ status, error });

  // Value is on: if we changed it on an edit form, save it.
  const onNow = () => {
    if (confirmDialogs && allowSave) {
      const save = nearbyButton(label, ['save']);
      if (save) { save.click(); return result('saving'); }
    }
    return result('on');
  };

  const control = controls[0];
  const kind = control && kindOf(control);

  if (kind === 'toggle') {
    const on = control.tagName === 'INPUT' ? control.checked : control.getAttribute('aria-checked') === 'true' || control.getAttribute('aria-pressed') === 'true';
    if (on) return onNow();
    if (!allowClick) return result('off');
    // The SLDS toggle input is visually hidden; click its visible "faux" switch if present.
    const faux = control.parentElement && control.parentElement.querySelector('.slds-checkbox_faux_container, .slds-checkbox_faux');
    (faux && visible(faux) ? faux : control).click();
    if (control.tagName === 'INPUT' && !control.checked) control.click();
    return result('clicked');
  }

  if (kind === 'select') {
    const current = control.options[control.selectedIndex];
    if (current && ON_RE.test(norm(current.textContent))) return onNow();
    if (!allowClick) return result('off');
    const target = [...control.options].find((o) => ON_RE.test(norm(o.textContent)));
    if (!target) return { status: 'nocontrol', error, diag: describe(label) };
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(control, target.value);
    fire(control);
    return result('clicked');
  }

  if (kind === 'combobox') {
    // The current value is the control's own text/value, not its accessible label.
    const shown = norm(control.tagName === 'INPUT' ? control.value : control.getAttribute('data-value') || control.getAttribute('aria-valuetext') || control.textContent);
    if (ON_RE.test(shown)) return onNow();
    if (!allowClick) return OFF_RE.test(shown) || !shown ? result('off') : { status: 'nocontrol', error, diag: describe(label) };
    if (control.getAttribute('aria-expanded') !== 'true') {
      control.click();
      return result('opening');
    }
    const option = allElements(document).find((o) => role(o) === 'option' && visible(o) && ON_RE.test(norm(o.textContent)));
    if (!option) return { status: 'nocontrol', error, diag: describe(label) };
    option.click();
    return result('clicked');
  }

  if (kind === 'radio') {
    const radios = controls.filter(isRadio);
    const checked = radios.find((r) => (r.tagName === 'INPUT' ? r.checked : r.getAttribute('aria-checked') === 'true'));
    if (checked && ON_RE.test(textFor(checked))) return onNow();
    if (!allowClick) return result('off');
    const target = radios.find((r) => ON_RE.test(textFor(r)));
    if (!target) return { status: 'nocontrol', error, diag: describe(label) };
    target.click();
    return result('clicked');
  }

  // No control: a read-only value next to the label (e.g. "Enable Developer Console  Inactive").
  let row = label;
  let value = '';
  for (let i = 0; i < 4 && row && !value; i++) {
    row = parentAcrossShadow(row);
    const rest = norm((row && row.textContent) || '').replace(/^.*?enable developer console\s*/i, '').split(' ')[0] || '';
    if (ON_RE.test(rest) || OFF_RE.test(rest)) value = rest;
  }
  if (ON_RE.test(value)) return onNow();
  if (OFF_RE.test(value)) {
    if (!allowClick) return result('off');
    const edit = nearbyButton(label, ['edit']);
    if (edit) { edit.click(); return result('editing'); }
  }
  return { status: 'nocontrol', error, diag: describe(label) };
}

function showToast(message, kind) {
  const ID = 'sfdt-toast';
  let el = document.getElementById(ID);
  if (!el) {
    el = document.createElement('div');
    el.id = ID;
    Object.assign(el.style, {
      position: 'fixed', top: '16px', right: '16px', zIndex: 2147483647, maxWidth: '420px',
      padding: '12px 16px', borderRadius: '6px', font: '13px/1.45 system-ui, sans-serif',
      whiteSpace: 'pre-line', boxShadow: '0 4px 16px rgba(0,0,0,.25)', color: '#fff',
      transition: 'opacity .3s',
    });
    document.documentElement.appendChild(el);
  }
  el.style.background = { info: '#0176d3', success: '#2e844a', error: '#ba0517' }[kind] || '#444';
  el.style.opacity = '1';
  el.textContent = 'DevFlip: ' + message;
  clearTimeout(window.__sfdtToastTimer);
  window.__sfdtToastTimer = setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 400); },
    kind === 'info' ? 60000 : 10000);
}
