# DevFlip for Salesforce

One keystroke (**Ctrl+Shift+9**, **⌘+Shift+9** on Mac) prepares the Salesforce org in the current tab for development:

- turns on Developer Console
- turns off "Store Only Aggregated Code Coverage"
- turns off "Use Lightning Web Security for Lightning web components and Aura components"

It uses the Salesforce session already open in the browser. It includes a demo with a simulated org, so you can try it without Salesforce.

## Install

- [Chrome Web Store](https://chromewebstore.google.com/detail/devflip-for-salesforce/amkhlhlkmfhnphokpmkegfeoegomfoic) (also works in Brave, Opera and Vivaldi)
- [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/devflip-for-salesforce/)
- [Mac App Store](https://apps.apple.com/rs/app/devflip-for-salesforce/id6844757830?mt=12) (Safari)

## Project layout

```
src/              the extension: edit files here
  manifest.json   ONE manifest for every browser, with {{browser}} tags (see below)
build.mjs         makes a package for each browser from src/
dist/             build output (created by build.mjs; don't edit, it's replaced on every build)
```

## Build

You need [Node.js](https://nodejs.org) 18 or newer, with no npm packages. On a Mac, `brew install node` also works.

```bash
node build.mjs            # all browsers
node build.mjs edge       # only one (chrome, edge, firefox or safari)
```

| Output | Use it for |
|---|---|
| `dist/DevFlip-<version>-chrome.zip` | Upload to the Chrome Web Store. The `dist/chrome/` folder works with **Load unpacked** in Chrome, Brave, Opera and Vivaldi. |
| `dist/DevFlip-<version>-edge.zip` | Upload to Microsoft Edge Add-ons (Partner Center). For testing, load `dist/edge/` with **Load unpacked** in `edge://extensions`. |
| `dist/DevFlip-<version>-firefox.zip` | Upload to addons.mozilla.org. For a quick test, load `dist/firefox/manifest.json` in `about:debugging`. |
| `dist/safari/` | Make or update the Mac app (see below). |

The build stops with a clear message when:
- a `{{tag}}` names an unknown browser, or is left in the output;
- the version number is malformed;
- the description is too long (Safari allows 112 characters, the others 132);
- the manifest points to a file that isn't in `src/`.

It also warns when a `.js` file contains non-ASCII characters, which Safari can show garbled (`âœ“` instead of `✓`). Write `✓` instead.

## One manifest, three browsers

`src/manifest.json` is a normal manifest, except that a key or a list item can start with a tag saying which browsers it belongs to:

```jsonc
"background": {
  "{{chrome|safari}}.service_worker": "background.js",    // Chrome and Safari
  "{{firefox|safari}}.scripts": ["lib.js", "background.js"]  // Firefox and Safari
},
"permissions": ["cookies", "scripting", "storage", "{{chrome|firefox}}.notifications"],
"{{firefox}}.browser_specific_settings": { ... }           // Firefox only
```

- **Untagged keys** go to every browser.
- **A tagged key replaces an untagged one with the same name.** For example, `"{{safari}}.default_title"` overrides `"default_title"` in the Safari build.
- **`edge` follows `chrome`:** every `{{chrome}}` line is also in the Edge build. Use `{{edge}}` for something only Edge should get.
- **The `chrome` build also works in** Brave, Opera and Vivaldi.

What differs today:

| | Chrome | Edge | Firefox | Safari |
|---|---|---|---|---|
| Background | `service_worker` | `service_worker` | `scripts` | both |
| `notifications` permission | yes | yes | yes | no (Safari doesn't support it) |
| `browser_specific_settings` (Firefox ID, minimum version) | no | no | yes | no |
| Toolbar tooltip | Ctrl+Shift+9 | Ctrl+Shift+9 | Ctrl+Shift+9 | Command+Shift+9 |

To release a new version, change `"version"` once in `src/manifest.json` and run `node build.mjs`.

## Safari (Mac App Store)

**First time:** make the Xcode project from the Safari build.

```bash
node build.mjs safari
xcrun safari-web-extension-converter dist/safari \
  --macos-only --copy-resources \
  --app-name "DevFlip for Salesforce" \
  --bundle-identifier com.andjelkadzida.devflipsf \
  --project-location ~/Projects
```

**Updates:**
1. Run `node build.mjs safari`.
2. Copy everything in `dist/safari/` over the files in the Xcode project's extension **Resources** folder. Any *new* file must also be dragged into Xcode with the Extension target ticked.
3. In Xcode, set **Version** to match the manifest and raise **Build** on both targets.
4. **Product → Clean Build Folder → Archive → Upload.**

Files written by the build don't carry macOS's download "quarantine" tag, so App Store Connect won't reject them for it. If you copy files that you downloaded, remove the tag first with `xattr -dr com.apple.quarantine <folder>`.

## Install for testing

| Browser | How |
|---|---|
| Chrome, Brave, Vivaldi | `chrome://extensions` → **Developer mode** → **Load unpacked** → `dist/chrome` |
| Edge | `edge://extensions` → **Developer mode** → **Load unpacked** → `dist/edge` |
| Firefox | `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → `dist/firefox/manifest.json` |
| Safari | Run the app from Xcode (⌘R), then tick DevFlip in Safari → Settings → Extensions |

## How it works

- **Session.** The extension reads the org's `sid` login cookie. It works out the org's API address from the page you're on, for example `…my.salesforce-setup.com` or `…lightning.force.com` gives `…my.salesforce.com`. It calls only that org's own APIs and sends nothing anywhere else.
- **Code coverage and LWS.** These are changed with a Metadata API deploy that touches only the following fields; everything else in the org stays as it is:
  - `ApexSettings.enableAggregateCodeCoverageOnly = false`
  - `SecuritySettings.sessionSettings.lockerServiceNext = false`
- **Checks, then skips what's in place.** DevFlip reads the current value of each selected setting and changes only the ones that aren't set yet. The result shows one line per setting, in this order: Developer Console, then "Store Only Aggregated Code Coverage", then Lightning Web Security. Each line says "already …, skipped" or shows the change.
- **Developer Console.** Salesforce hasn't documented an API for this setting.
  - If the org's Metadata API has a field for it, DevFlip reads and sets it there, on every run, without opening any tab.
  - Otherwise the only place to see it is Setup → Web Console. DevFlip checks it there in a background tab (found with Quick Find the first time, then remembered) and turns it on if needed. It handles a switch, a dropdown, radio buttons, or a value with **Edit** and **Save**, and always closes the tab.
  - Once a check has shown it on, later runs in that org report "Developer Console already on, skipped" without opening Setup. If someone turns it off later, click **Re-check Developer Console on the next run** in the popup.
  - If DevFlip can't read or operate the setting, it gives up within seconds and says so; the log describes what it found next to the setting.
- **Speed.** The checks run in parallel. Each org's API version, Metadata API lookup, Setup page address and Developer Console state are remembered, so later runs skip those lookups.

## Code structure (`src/background.js`)

The background script is organised around a few design patterns, so each part has one job and can change without touching the others:

| Part | Pattern | What it does |
|---|---|---|
| `SETTINGS` | Strategy (registry) | One entry per org setting: option name, label, target value and where it lives in the Metadata API. Adding a setting means adding an entry here and a checkbox in `popup.html`. The real run, the demo, the "already set" check, the deploy and the result lines all pick it up. |
| `applySettings()` | Pipeline | The steps every run follows. It talks to an org only through a gateway, so it doesn't know whether the org is real or the demo. |
| `SalesforceGateway` / `DemoGateway` | Strategy | Two interchangeable orgs. The real one uses `SalesforceSession` (the browser's login), `MetadataApi` (REST and SOAP calls) and `SetupPageAutomation` (the Developer Console switch); the demo uses extension storage. |
| `Run`, `SalesforceRun`, `DemoRun` | Template Method | The fixed run skeleton (one run at a time, start, execute, finish) with the parts that differ filled in by each run type. |
| `RunReport` + `Observers` | Observer | The run only reports; observers turn that into the toolbar badge, the popup log, the in-page message and the notification. |
| `Store`, `OrgCache`, `NULL_CACHE` | Repository, Null Object | All storage access in one place, with updates queued so parallel steps never overwrite each other. The demo uses a cache that remembers nothing. |
| `BrowserAdapter` | Adapter | Hides the differences between Chrome, Firefox and Safari (cookie stores, missing notifications). |
| `runOnTab()` | Factory | Picks the demo or the real run for the current tab. |

`devConsoleUiStep()` and `showToast()` run inside Salesforce pages, so they must stay self-contained. Don't move them into classes or make them use anything outside the function.

## Limitations

- Orgs with **API Access Control** may block API calls made with the browser session.
- Turning off LWS switches the whole org back to Lightning Locker, so use DevFlip in sandboxes and development orgs.
