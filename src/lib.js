/*
 * Pure helpers (no browser APIs) shared by the background script.
 * Kept dependency-free so it runs in a Chrome service worker, a Firefox
 * event page, Safari, and Node (for tests).
 */
(function (root) {
  'use strict';

  const MD_NS = 'http://soap.sforce.com/2006/04/metadata';

  /* ------------------------------------------------------------------ */
  /* Salesforce host handling                                            */
  /* ------------------------------------------------------------------ */

  // Hosts where a Salesforce UI tab can live.
  const SF_UI_HOST_RE =
    /(\.force\.com|\.salesforce\.com|\.salesforce-setup\.com|\.cloudforce\.com|\.force\.mil|\.salesforce\.mil|\.salesforce-setup\.mil|\.sfcrmapps\.cn|\.sfcrmproducts\.cn|\.salesforce-setup\.cn)$/i;

  // Hosts whose "sid" cookie is valid for the REST / SOAP APIs.
  const SF_API_HOST_RE =
    /(\.my\.salesforce\.com|\.my\.salesforce\.mil|\.my\.sfcrmproducts\.cn|^[a-z0-9-]+\.salesforce\.com|\.cloudforce\.com)$/i;

  // Hosts that are never an org's API host.
  const SF_NOT_API_RE =
    /(^|\.)(help|trailhead|developer|login|test|appexchange|status|www|admin)\.salesforce\.com$|\.lightning\.force\.com$|\.vf\.force\.com$|\.visualforce\.com$|salesforce-setup\./i;

  function isSalesforceUiHost(hostname) {
    return SF_UI_HOST_RE.test(hostname || '');
  }

  /**
   * The org's API host for a UI host, e.g.
   *   acme.lightning.force.com                         -> acme.my.salesforce.com
   *   x-dev-ed.trailblaze.my.salesforce-setup.com      -> x-dev-ed.trailblaze.my.salesforce.com
   *   acme--dev.sandbox.lightning.force.com            -> acme--dev.sandbox.my.salesforce.com
   *   acme--dev--c.sandbox.vf.force.com                -> acme--dev.sandbox.my.salesforce.com
   * Returns null when the host doesn't follow the My Domain pattern.
   */
  function apiHostFromUiHost(hostname) {
    const h = cleanDomain(hostname);
    let m;
    if (/\.my\.salesforce\.(com|mil)$/.test(h)) return h;
    if ((m = h.match(/^(.+)\.my\.salesforce-setup\.(com|mil)$/))) return `${m[1]}.my.salesforce.${m[2]}`;
    if ((m = h.match(/^(.+)\.lightning\.force\.com$/))) return `${m[1]}.my.salesforce.com`;
    if ((m = h.match(/^(.+)--[a-z0-9_]+\.((?:[a-z0-9-]+\.)?)vf\.force\.com$/))) return `${m[1]}.${m[2]}my.salesforce.com`;
    if ((m = h.match(/^(.+)\.my\.site\.com$/))) return null; // Experience Cloud sites: not an admin session
    return null;
  }

  function cleanDomain(d) {
    return String(d || '').replace(/^\./, '').toLowerCase();
  }

  function orgIdFromSid(sid) {
    const i = String(sid || '').indexOf('!');
    return i > 0 ? sid.slice(0, i) : null;
  }

  /**
   * Given the sid cookie of the current tab and every "sid" cookie visible
   * to the extension, pick the cookie that can call the API for the same org.
   */
  function pickApiSession(currentHost, currentSid, allSidCookies) {
    const orgId = orgIdFromSid(currentSid);
    if (!orgId) return null;
    const host = cleanDomain(currentHost);

    // Current tab already on the API host (e.g. Classic on *.my.salesforce.com).
    if (SF_API_HOST_RE.test(host) && !SF_NOT_API_RE.test(host)) {
      return { host, sid: currentSid, orgId };
    }

    const candidates = (allSidCookies || [])
      .map((c) => ({ host: cleanDomain(c.domain), sid: c.value }))
      .filter((c) => c.sid && c.sid.startsWith(orgId + '!'))
      .filter((c) => SF_API_HOST_RE.test(c.host) && !SF_NOT_API_RE.test(c.host));

    candidates.sort((a, b) => score(b.host) - score(a.host));
    return candidates.length ? { ...candidates[0], orgId } : null;

    function score(h) {
      if (/\.my\.salesforce\.(com|mil)$/.test(h)) return 3;
      if (/\.my\./.test(h)) return 2;
      return 1;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Minimal XML parser (service workers have no DOMParser)              */
  /* ------------------------------------------------------------------ */

  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e) => {
      const k = e.toLowerCase();
      if (k === 'lt') return '<';
      if (k === 'gt') return '>';
      if (k === 'amp') return '&';
      if (k === 'quot') return '"';
      if (k === 'apos') return "'";
      if (k[1] === 'x') return String.fromCodePoint(parseInt(k.slice(2), 16));
      return String.fromCodePoint(parseInt(k.slice(1), 10));
    });
  }

  function escapeXml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  /** Parses XML into {name, attrs, children, text} nodes. Names lose their prefix. */
  function parseXml(xml) {
    const root = { name: '#root', attrs: {}, children: [], text: '' };
    const stack = [root];
    const re =
      /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(xml))) {
      const top = stack[stack.length - 1];
      if (m[1] !== undefined) {
        top.text += m[1];
      } else if (m[3]) {
        const name = m[3].includes(':') ? m[3].split(':').pop() : m[3];
        if (m[2] === '/') {
          if (stack.length > 1) stack.pop();
        } else {
          const attrs = {};
          (m[4] || '').replace(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g, (_, k, __, v1, v2) => {
            attrs[k] = decodeEntities(v1 !== undefined ? v1 : v2);
          });
          const node = { name, attrs, children: [], text: '' };
          top.children.push(node);
          if (m[5] !== '/') stack.push(node);
        }
      } else if (m[6] !== undefined) {
        top.text += decodeEntities(m[6]);
      }
    }
    return root;
  }

  function findAll(node, name, out = []) {
    for (const c of node.children) {
      if (c.name === name) out.push(c);
      findAll(c, name, out);
    }
    return out;
  }
  function find(node, name) {
    return findAll(node, name)[0] || null;
  }
  function textOf(node, name) {
    const n = name ? find(node, name) : node;
    return n ? n.text.trim() : null;
  }
  function childText(node, name) {
    const n = node.children.find((c) => c.name === name);
    return n ? n.text.trim() : null;
  }

  /* ------------------------------------------------------------------ */
  /* SOAP envelopes for the Metadata API                                 */
  /* ------------------------------------------------------------------ */

  function soapEnvelope(sessionId, bodyXml) {
    return (
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ' +
      'xmlns:met="' + MD_NS + '">' +
      '<soapenv:Header><met:SessionHeader><met:sessionId>' + escapeXml(sessionId) +
      '</met:sessionId></met:SessionHeader></soapenv:Header>' +
      '<soapenv:Body>' + bodyXml + '</soapenv:Body></soapenv:Envelope>'
    );
  }

  const soapBodies = {
    describeMetadata: (version) =>
      '<met:describeMetadata><met:asOfVersion>' + version + '</met:asOfVersion></met:describeMetadata>',
    describeValueType: (typeName) =>
      '<met:describeValueType><met:type>{' + MD_NS + '}' + escapeXml(typeName) +
      '</met:type></met:describeValueType>',
    readMetadata: (type, fullNames) =>
      '<met:readMetadata><met:type>' + escapeXml(type) + '</met:type>' +
      fullNames.map((n) => '<met:fullNames>' + escapeXml(n) + '</met:fullNames>').join('') +
      '</met:readMetadata>',
    deploy: (zipBase64) =>
      '<met:deploy><met:ZipFile>' + zipBase64 + '</met:ZipFile><met:DeployOptions>' +
      '<met:rollbackOnError>true</met:rollbackOnError>' +
      '<met:singlePackage>true</met:singlePackage>' +
      '</met:DeployOptions></met:deploy>',
    checkDeployStatus: (id) =>
      '<met:checkDeployStatus><met:asyncProcessId>' + escapeXml(id) +
      '</met:asyncProcessId><met:includeDetails>true</met:includeDetails></met:checkDeployStatus>',
  };

  /* ------------------------------------------------------------------ */
  /* Settings files                                                      */
  /* ------------------------------------------------------------------ */

  /**
   * changes: [{ settingsName: 'Apex', xml: '<enableAggregate...>false</...>' }, ...]
   * Settings deploys are partial: fields that aren't in the file are left alone.
   */
  function buildSettingsPackage(changes, apiVersion) {
    const files = {};
    const members = [];
    for (const ch of changes) {
      members.push(ch.settingsName);
      const root = ch.settingsName + 'Settings';
      files['settings/' + ch.settingsName + '.settings'] =
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<' + root + ' xmlns="' + MD_NS + '">\n' + ch.xml + '\n</' + root + '>\n';
    }
    files['package.xml'] =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<Package xmlns="' + MD_NS + '">\n  <types>\n' +
      members.map((m) => '    <members>' + escapeXml(m) + '</members>\n').join('') +
      '    <name>Settings</name>\n  </types>\n  <version>' + apiVersion + '</version>\n</Package>\n';
    return files;
  }

  /* ------------------------------------------------------------------ */
  /* ZIP (store, no compression) + base64                                */
  /* ------------------------------------------------------------------ */

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  /** files: { 'path/name': stringContent } -> Uint8Array zip */
  function makeZip(files) {
    const enc = new TextEncoder();
    const locals = [];
    const centrals = [];
    let offset = 0;
    const dosTime = 0, dosDate = (2020 - 1980) << 9 | (1 << 5) | 1;

    for (const [name, content] of Object.entries(files)) {
      const nameBytes = enc.encode(name);
      const data = enc.encode(content);
      const crc = crc32(data);

      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true); // UTF-8 names
      lh.setUint16(8, 0, true); // stored
      lh.setUint16(10, dosTime, true);
      lh.setUint16(12, dosDate, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true);
      lh.setUint32(22, data.length, true);
      lh.setUint16(26, nameBytes.length, true);
      lh.setUint16(28, 0, true);
      locals.push(new Uint8Array(lh.buffer), nameBytes, data);

      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);
      ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 0, true);
      ch.setUint16(12, dosTime, true);
      ch.setUint16(14, dosDate, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, data.length, true);
      ch.setUint32(24, data.length, true);
      ch.setUint16(28, nameBytes.length, true);
      ch.setUint32(42, offset, true);
      centrals.push(new Uint8Array(ch.buffer), nameBytes);

      offset += 30 + nameBytes.length + data.length;
    }

    const centralSize = centrals.reduce((s, a) => s + a.length, 0);
    const count = Object.keys(files).length;
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, count, true);
    end.setUint16(10, count, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);

    const parts = [...locals, ...centrals, new Uint8Array(end.buffer)];
    const out = new Uint8Array(parts.reduce((s, a) => s + a.length, 0));
    let p = 0;
    for (const a of parts) { out.set(a, p); p += a.length; }
    return out;
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(bin);
  }

  const api = {
    MD_NS,
    isSalesforceUiHost,
    orgIdFromSid,
    pickApiSession,
    apiHostFromUiHost,
    parseXml,
    find,
    findAll,
    textOf,
    childText,
    escapeXml,
    soapEnvelope,
    soapBodies,
    buildSettingsPackage,
    crc32,
    makeZip,
    bytesToBase64,
  };

  root.SFDT = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
