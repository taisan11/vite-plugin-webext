# vite-plugin-webext

[![npm version](https://img.shields.io/npm/v/@taisan11/vite-plugin-webext)](https://npmjs.com/package/@taisan11/vite-plugin-webext)
[![npm downloads](https://img.shields.io/npm/dm/@taisan11/vite-plugin-webext)](https://npmjs.com/package/@taisan11/vite-plugin-webext)
[![License](https://img.shields.io/npm/l/@taisan11/vite-plugin-webext)](LICENSE)
[![Stars](https://img.shields.io/github/stars/taisan11/vite-plugin-webext)]

`@taisan11/vite-plugin-webext` is a Vite plugin for building cross-browser WebExtensions.
[日本語](README.ja.md) / English

## Features
- 💡 Lightweight output using static transforms
- 🔩 Simple plugin layer
- 📦 Built-in ZIP output
- ⚡️ Fast builds with Vite
- 🧩 Complete TypeScript support

## Usage Guide
### Installation
To add the plugin to an existing project:

```bash
# Other package managers work too
bun add @taisan11/vite-plugin-webext
```

To create a new project:

```bash
bunx @taisan11/vite-plugin-webext init [dir]
```

If `[dir]` is omitted, the project is created in the current directory. Existing files are not overwritten.
### Configuration
Define the manifest, default browser, and other settings in the Vite plugin options.
```ts
import { defineConfig } from 'vite'
import { webext } from '@taisan11/vite-plugin-webext'

export default defineConfig({
  plugins: [
    webext({
      defaultBrowser: 'chrome',
      manifest: {
        manifest_version: 3,
        name: 'My Extension',
        version: '1.0.0',
        background: {
          service_worker: 'src/background.ts',
          type: 'module',
        },
        action: {
          default_popup: 'src/popup/index.html',
        },
      },
    }),
  ],
})
```

`manifest` is required. In addition to an object, you can specify a factory such as `(browser) => manifest`.
As shown above, if you directly specify TypeScript files for required file names such as manifest entry points, they are bundled automatically.
When using browser APIs for extensions, use `browser.*`.
`browser.*` is statically transformed to `chrome.*` / `browser.*` according to the build target.

For browser-specific manifest fields, use the typed `chrome` and `firefox` blocks. They are deep-merged into the shared manifest only for the matching target and stripped from the output manifest. Arrays in an override replace the base array.
```ts
webext({
  manifest: {
    manifest_version: 3,
    name: 'My Extension',
    version: '1.0.0',
    action: { default_popup: 'src/popup/index.html' },
    chrome: {
      minimum_chrome_version: '120',
    },
    firefox: {
      browser_specific_settings: {
        gecko: { id: 'my-extension@example.com', strict_min_version: '128.0' },
      },
    },
  },
})
```
The `ChromeManifest` and `FirefoxManifest` types and `defineManifest()` helper are exported for typing manifests in separate files.
#### Enabling types
**This file is created automatically when you initialize with the CLI.**
Create `src/env.d.ts` in your extension project and add the following:

```ts
/// <reference types="@taisan11/vite-plugin-webext/types" />
```

This provides types for the global `browser.*` and `import.meta.env.BROWSER` / `IS_CHROME` / `IS_FIREFOX`.
### Builds
The Vite `--mode` option is used to determine the target environment for the build.

|Mode|Description|
|---|---|
|chrome|Builds for Chrome|
|firefox|Builds for Firefox|
|chrome-zip|Builds for Chrome and generates distribution source ZIP and `chrome.zip`|
|firefox-zip|Builds for Firefox and generates distribution source ZIP and `firefox.zip`|

For modes other than `chrome` / `firefox` / `chrome-zip` / `firefox-zip`, `defaultBrowser` is used.
By default, output is written to `dist/chrome/` / `dist/firefox/`. `chrome-zip` / `firefox-zip` also generate the following ZIPs:

- `dist/<browser>-<version>-source.zip`
- `dist/<browser>.zip` (the built extension directory)
### Detailed API Reference
#### import.meta.*
`import.meta.env` defines the following values depending on the build target.

|Name|Type|Description|
|---|---|---|
|`BROWSER`|`'chrome' \| 'firefox'`|Target browser for the build|
|`IS_CHROME`|`boolean`|`true` for Chrome builds|
|`IS_FIREFOX`|`boolean`|`true` for Firefox builds|
|`WEBEXT_UNLISTED_SCRIPT_PATHS`|`string \| Readonly<Record<string, string>>`|Output paths for unlisted scripts used by `injectScript` (internal to the plugin)|

```ts
if (import.meta.env.IS_CHROME) {
  // Chrome-specific processing
}
```

#### i18n
Enable i18n with `i18n: true` or `i18n: { localeDir, defaultLocale }`.

```ts
webext({
  manifest,
  i18n: true,
})
```

Exporting `defineLocale(...)` from `src/locale/[localeName].ts` generates `_locales/<locale>/messages.json` and the type declaration `src/locale/webext-i18n.d.ts`.

```ts
import { defineLocale } from '@taisan11/vite-plugin-webext/i18n'

export default defineLocale({
  appTitle: 'My Extension',
  openSettings: 'Open Settings',
})
```

Use `t(id)` in extension code.

```ts
import { t } from '@taisan11/vite-plugin-webext/i18n'

const title = t('appTitle')
```

At build time, `t('appTitle')` is statically replaced with `browser.i18n.getMessage('appTitle')` (`chrome.i18n.getMessage` for Chrome). Locale values must be static literals; spread and computed expressions cause build errors.

When i18n is enabled, `manifest.default_locale` is required. If there is only one locale, it is set automatically; with multiple locales, specify `manifest.default_locale` or `i18n.defaultLocale`.

#### Messaging helpers
Augment `WebextMessageMap` to define request/response types for each message name.

```ts
declare global {
  interface WebextMessageMap {
    getProfile: { request: { userId: string }; response: { name: string } }
  }
}
```

Typed helpers are available from `@taisan11/vite-plugin-webext/messaging`.

```ts
import { onMessage, sendMessage, sendMessageToTab } from '@taisan11/vite-plugin-webext/messaging'

const profile = await sendMessage('getProfile', { userId: '42' })
await sendMessageToTab(1, 'getProfile', { userId: '42' })

const removeListener = onMessage('getProfile', async ({ userId }, sender) => {
  return { name: userId }
})
// Call removeListener() to unregister the handler.
```

At build time, they are statically replaced with the following native APIs.

- `sendMessage(type, payload, options?)` → `browser.runtime.sendMessage({ type, payload }, options?)`
- `sendMessageToTab(tabId, type, payload, options?)` → `browser.tabs.sendMessage(tabId, { type, payload }, options?)`
- `onMessage(type, handler)` → a `runtime.onMessage` listener that routes matching `type` messages to `handler(payload, sender)` and returns a cleanup function. Returning a value or Promise sends it as the response; `sender` is forwarded from the browser event.

#### injectScript/unlistedScript
Specifying a script name and source in `unlistedScripts` builds it as an extension resource without registering it in `content_scripts`.

```ts
webext({
  unlistedScripts: {
    mainWorld: 'src/main-world.ts',
  },
  manifest: {
    manifest_version: 3,
    name: 'My Extension',
    version: '1.0.0',
    content_scripts: [{ matches: ['*://*/*'], js: ['src/content.ts'] }],
  },
})
```

Define the unlisted script itself with `defineUnlistedScript`.

```ts
import { defineUnlistedScript } from '@taisan11/vite-plugin-webext/inject-script'

export default defineUnlistedScript(() => {
  console.log('running in the page')
})
```

Calling `injectScript('mainWorld')` from a content script injects the generated file into the page's main world. The `.js` extension can be omitted.

```ts
import { injectScript } from '@taisan11/vite-plugin-webext/inject-script'

await injectScript('mainWorld')
await injectScript('mainWorld', { keepInDom: true })
```

`injectScript` automatically registers the target script in `web_accessible_resources`. The actual filename, including the hash, is resolved from Vite's build manifest. Even for a single script, use the object form `unlistedScripts: { main: 'src/main-world.ts' }`.

`keepInDom` keeps the script element in the DOM after loading. `modifyScript` can modify the script element before it is appended. Content scripts and unlisted scripts are bundled separately so that no shared JS imports remain.

## For Contributors
### Development
Clone the repository and install dependencies.

```bash
bun install
```

Run type checking and tests.

```bash
bun run typecheck
bun run test
```

Documentation can be viewed with VitePress.

```bash
bun run docs:dev
```

To watch-build the plugin itself:

```bash
bun run build:watch
```

### Building
Generate JS and type declarations with `tsdown`.

```bash
bun run build
```

Artifacts are output to `dist/`. The `build` script runs `tsdown --dts`.

## License
MIT
