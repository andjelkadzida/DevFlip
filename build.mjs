#!/usr/bin/env node
/*
 * DevFlip build: one manifest template -> one package per browser.
 *
 *   node build.mjs                  build chrome, edge, firefox and safari
 *   node build.mjs firefox          build only Firefox (any list of targets works)
 *
 * In src/manifest.json, a key or a list item can start with a tag that says which
 * browsers it is for:
 *
 *   "{{firefox}}.browser_specific_settings": { ... }    only in the Firefox manifest
 *   "{{chrome|safari}}.service_worker": "background.js"  Chrome and Safari only
 *   "permissions": ["storage", "{{chrome|firefox}}.notifications"]
 *
 * Untagged keys go to every browser. A tagged key replaces an untagged key with the same
 * name, e.g. "{{safari}}.default_title" overrides "default_title" in the Safari build.
 * "edge" follows every {{chrome}} tag automatically; use {{edge}} for Edge-only lines.
 * The "chrome" build also works in Brave, Opera and Vivaldi.
 *
 * Output:  dist/chrome/, dist/firefox/, dist/safari/   (folders you can load unpacked)
 *          dist/DevFlip-<version>-chrome.zip            (upload to the Chrome Web Store)
 *          dist/DevFlip-<version>-edge.zip              (upload to Microsoft Edge Add-ons)
 *          dist/DevFlip-<version>-firefox.zip           (upload to addons.mozilla.org)
 * Safari has no zip: run Apple's converter on dist/safari (see README.md).
 *
 * No npm packages needed: Node.js 18 or newer is enough.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');

// "follows": a target also takes every key tagged for these browsers (Edge is Chromium,
// so {{chrome}} lines apply to it too, while {{edge}} lines stay Edge-only).
const TARGETS = {
  chrome: { zip: true, maxDescription: 132, label: 'Chrome, Brave, Opera, Vivaldi' },
  edge: { zip: true, maxDescription: 132, label: 'Microsoft Edge', follows: ['chrome'] },
  firefox: { zip: true, maxDescription: 132, label: 'Firefox' },
  safari: { zip: false, maxDescription: 112, label: 'Safari (run the Xcode converter on this folder)' },
};
const TAG = /^\{\{([a-z|]+)\}\}\.([\s\S]*)$/;
const SKIP = new Set(['.DS_Store', 'Thumbs.db', 'manifest.json']);

/* ---------------------------------------------------------------- template */

function tagTargets(tag, where) {
  const names = tag.split('|');
  for (const n of names) {
    if (!TARGETS[n]) throw new Error(`Unknown browser "${n}" in {{${tag}}} at ${where}. Use: ${Object.keys(TARGETS).join(', ')}`);
  }
  return names;
}

function applies(tag, target, where) {
  const names = tagTargets(tag, where);
  return names.includes(target) || (TARGETS[target].follows || []).some((t) => names.includes(t));
}

function resolve(value, target, where = 'manifest') {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => {
      if (typeof item === 'string') {
        const m = item.match(TAG);
        if (m) return applies(m[1], target, `${where}[${i}]`) ? [m[2]] : [];
      }
      return [resolve(item, target, `${where}[${i}]`)];
    });
  }
  if (value && typeof value === 'object') {
    const out = {};
    const entries = Object.entries(value);
    for (const [k, v] of entries) if (!TAG.test(k)) out[k] = resolve(v, target, `${where}.${k}`);
    for (const [k, v] of entries) {
      const m = k.match(TAG);
      if (m && applies(m[1], target, `${where}.${k}`)) out[m[2]] = resolve(v, target, `${where}.${m[2]}`);
    }
    return out;
  }
  return value;
}

/* ---------------------------------------------------------------- checks */

function check(manifest, target, files) {
  const problems = [];
  const json = JSON.stringify(manifest);
  if (json.includes('{{')) problems.push('a {{...}} tag was left in the manifest (check its spelling)');

  if (!/^\d+(\.\d+){0,3}$/.test(String(manifest.version))) problems.push(`version "${manifest.version}" must be 1 to 4 numbers separated by dots`);
  const max = TARGETS[target].maxDescription;
  const desc = manifest.description || '';
  if (!desc) problems.push('description is missing');
  if (desc.length > max) problems.push(`description is ${desc.length} characters; ${target} allows ${max}`);
  if ((manifest.name || '').length > 75) problems.push(`name is ${manifest.name.length} characters; the limit is 75`);

  // Every file the manifest points to must exist.
  const refs = [];
  const add = (p, label) => p && refs.push([p, label]);
  Object.values(manifest.icons || {}).forEach((p) => add(p, 'icons'));
  Object.values((manifest.action && manifest.action.default_icon) || {}).forEach((p) => add(p, 'action.default_icon'));
  add(manifest.action && manifest.action.default_popup, 'action.default_popup');
  add(manifest.background && manifest.background.service_worker, 'background.service_worker');
  ((manifest.background && manifest.background.scripts) || []).forEach((p) => add(p, 'background.scripts'));
  for (const [p, label] of refs) if (!files.includes(p)) problems.push(`${label} points to "${p}", which isn't in src/`);
  if (!manifest.background || (!manifest.background.service_worker && !manifest.background.scripts)) {
    problems.push('no background script for this browser');
  }
  return problems;
}

// Safari can read extension scripts in the wrong text encoding, which garbles symbols
// like the check mark. Keeping .js files plain ASCII (write ✓ instead) avoids that.
function warnNonAscii(files) {
  const warnings = [];
  for (const f of files.filter((f) => f.endsWith('.js'))) {
    const bytes = fs.readFileSync(path.join(SRC, f));
    const i = bytes.findIndex((b) => b > 127);
    if (i >= 0) {
      const line = bytes.subarray(0, i).toString('latin1').split('\n').length;
      warnings.push(`${f} line ${line} has a non-ASCII character; Safari may show it garbled. Use a \\uXXXX escape.`);
    }
  }
  return warnings;
}

/* ---------------------------------------------------------------- files + zip */

function listFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return listFiles(full, base);
    if (SKIP.has(e.name) && path.dirname(full) === base) return [];
    if (e.name === '.DS_Store' || e.name === 'Thumbs.db') return [];
    return [path.relative(base, full).split(path.sep).join('/')];
  }).sort();
}

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Plain ZIP ("stored", no compression): every store accepts it and it needs no packages.
function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  const date = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, nameBuf, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(date, 14); cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, end]);
}

/* ---------------------------------------------------------------- main */

function main() {
  const wanted = process.argv.slice(2).map((t) => t.toLowerCase());
  for (const t of wanted) if (!TARGETS[t]) { console.error(`Unknown target "${t}". Use: ${Object.keys(TARGETS).join(', ')}`); process.exit(1); }
  const targets = wanted.length ? wanted : Object.keys(TARGETS);

  let template;
  try {
    template = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
  } catch (e) {
    console.error('src/manifest.json is not valid JSON: ' + e.message);
    process.exit(1);
  }
  const files = listFiles(SRC);
  for (const w of warnNonAscii(files)) console.warn('Warning: ' + w);

  let failed = false;
  fs.mkdirSync(DIST, { recursive: true });
  for (const target of targets) {
    let manifest;
    try {
      manifest = resolve(template, target);
    } catch (e) {
      console.error(`✗ ${target}: ${e.message}`);
      failed = true;
      continue;
    }
    const problems = check(manifest, target, files);
    if (problems.length) {
      console.error(`✗ ${target}:\n  - ` + problems.join('\n  - '));
      failed = true;
      continue;
    }

    const out = path.join(DIST, target);
    fs.rmSync(out, { recursive: true, force: true });
    const manifestText = JSON.stringify(manifest, null, 2) + '\n';
    const entries = [['manifest.json', Buffer.from(manifestText, 'utf8')]];
    for (const f of files) entries.push([f, fs.readFileSync(path.join(SRC, f))]);
    for (const [name, data] of entries) {
      fs.mkdirSync(path.dirname(path.join(out, name)), { recursive: true });
      fs.writeFileSync(path.join(out, name), data);
    }

    let line = `✓ ${target.padEnd(8)} dist/${target}/`;
    if (TARGETS[target].zip) {
      const zipName = `DevFlip-${manifest.version}-${target}.zip`;
      fs.writeFileSync(path.join(DIST, zipName), zip(entries));
      line += `  +  dist/${zipName}`;
    }
    console.log(`${line}   (${TARGETS[target].label})`);
  }
  if (failed) process.exit(1);
}

main();
