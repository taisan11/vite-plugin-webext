# vite-plugin-webext

[![npm version](https://img.shields.io/npm/v/@taisan11/vite-plugin-webext)](https://npmjs.com/package/@taisan11/vite-plugin-webext)
[![npm downloads](https://img.shields.io/npm/dm/@taisan11/vite-plugin-webext)](https://npmjs.com/package/@taisan11/vite-plugin-webext)
[![License](https://img.shields.io/npm/l/@taisan11/vite-plugin-webext)](LICENSE)
[![Stars](https://img.shields.io/github/stars/taisan11/vite-plugin-webext)]

`@taisan11/vite-plugin-webext` は、WebExtension をクロスブラウザでビルドするための Vite プラグインです。
日本語 / [English](README.md)

## 特徴
- 💡 静的変換を用いた軽量な出力
- 🔩 シンプルなプラグインレイヤー
- 📦 zip出力内蔵
- ⚡️ Viteを用いた高速なビルド
- 🧩 完璧なTypeScriptサポート

## 使用ガイド
### 導入方法
既存のプロジェクトに追加する場合:

```bash
# 他のパッケージマネージャーでも可能
bun add @taisan11/vite-plugin-webext
```

新規プロジェクトを作成する場合:

```bash
bunx @taisan11/vite-plugin-webext init [dir]
```

`[dir]` を省略するとカレントディレクトリに作成されます。既存ファイルは上書きしません。
### 書き方
Vite Pluginの引数内にmanifestやdefault browserなどの定義を行います。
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

`manifest` は必須です。オブジェクトのほか、`(browser) => manifest` のファクトリも指定できます。
上記のように、manifestのentry pointなどで必要なファイル名は、TypeScriptのファイルを直接指定すれば自動でバンドルされます。

ブラウザ別のmanifestフィールドは型付きの`chrome` / `firefox`ブロックで指定できます。対象ブラウザに一致するブロックだけが共有manifestへdeep mergeされ、出力manifestからは`chrome` / `firefox`キーが取り除かれます。上書きブロック内の配列はベースの配列を置き換えます。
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
別ファイルでmanifestを型付けしたい場合は、`ChromeManifest` / `FirefoxManifest`型と`defineManifest()`ヘルパーを利用できます。
各種拡張機能用のブラウザAPIを用いる場合は`browser.*`を使用してください。
ビルド対象に合わせて`browser.*`を`chrome.*` / `browser.*`に静的に変換します。
#### 型を有効化する方法
**CLIで初期化した時に自動的に作成されます。**
拡張機能側のプロジェクトに `src/env.d.ts` を作成し、次を追加します。

```ts
/// <reference types="@taisan11/vite-plugin-webext/types" />
```

これで `browser.*` グローバルと `import.meta.env.BROWSER` / `IS_CHROME` / `IS_FIREFOX` に型が付きます。
### ビルド等
ビルド先の環境を判別するのに、viteのオプションの`--mode`を使用しています。

|モード名|機能|
|---|---|
|chrome|Chrome向けにビルドします|
|firefox|Firefox向けにビルドします|
|chrome-zip|Chrome向けにビルドし、配布用のsource zipと`chrome.zip`を生成します|
|firefox-zip|Firefox向けにビルドし、配布用のsource zipと`firefox.zip`を生成します|

`chrome` / `firefox` / `chrome-zip` / `firefox-zip` 以外のmodeでは`defaultBrowser`が使われます。
出力先はデフォルトで`dist/chrome/` / `dist/firefox/`です。`chrome-zip` / `firefox-zip`では次のZIPも生成されます。

- `dist/<browser>-<version>-source.zip`
- `dist/<browser>.zip`（ビルド済み拡張機能ディレクトリ）
### 詳細API解説
#### import.meta.*
`import.meta.env`にはビルド対象に応じて次の値が定義されます。

|名前|型|内容|
|---|---|---|
|`BROWSER`|`'chrome' \| 'firefox'`|ビルド対象のブラウザ|
|`IS_CHROME`|`boolean`|Chrome向けビルドなら`true`|
|`IS_FIREFOX`|`boolean`|Firefox向けビルドなら`true`|
|`WEBEXT_UNLISTED_SCRIPT_PATHS`|`string \| Readonly<Record<string, string>>`|`injectScript`が使う未列挙スクリプトの出力パス（プラグイン内部用）|

```ts
if (import.meta.env.IS_CHROME) {
  // Chrome固有の処理
}
```

#### i18n
`i18n: true`、または`i18n: { localeDir, defaultLocale }`で有効化します。

```ts
webext({
  manifest,
  i18n: true,
})
```

`src/locale/[localeName].ts`で`defineLocale(...)`をexportすると、`_locales/<locale>/messages.json`と型定義`src/locale/webext-i18n.d.ts`が生成されます。

```ts
import { defineLocale } from '@taisan11/vite-plugin-webext/i18n'

export default defineLocale({
  appTitle: 'My Extension',
  openSettings: 'Open Settings',
})
```

拡張機能コードでは`t(id)`を使えます。

```ts
import { t } from '@taisan11/vite-plugin-webext/i18n'

const title = t('appTitle')
```

ビルド時に`t('appTitle')`は`browser.i18n.getMessage('appTitle')`（Chromeでは`chrome.i18n.getMessage`）へ静的に置換されます。localeの値は静的なリテラルである必要があり、spreadや計算式はビルドエラーになります。

i18nを有効にすると`manifest.default_locale`が必要です。localeが1つだけなら自動設定され、複数ある場合は`manifest.default_locale`または`i18n.defaultLocale`を指定します。

#### メッセージングヘルパー
`WebextMessageMap`を拡張すると、メッセージ名ごとのリクエスト/レスポンス型を定義できます。

```ts
declare global {
  interface WebextMessageMap {
    getProfile: { request: { userId: string }; response: { name: string } }
  }
}
```

`@taisan11/vite-plugin-webext/messaging`から型付きヘルパーを利用できます。

```ts
import { onMessage, sendMessage, sendMessageToTab } from '@taisan11/vite-plugin-webext/messaging'

const profile = await sendMessage('getProfile', { userId: '42' })
await sendMessageToTab(1, 'getProfile', { userId: '42' })

const removeListener = onMessage('getProfile', async ({ userId }, sender) => {
  return { name: userId }
})
// ハンドラを解除する場合は removeListener() を呼びます。
```

ビルド時に次のネイティブAPIへ静的に置換されます。

- `sendMessage(type, payload, options?)` → `browser.runtime.sendMessage({ type, payload }, options?)`
- `sendMessageToTab(tabId, type, payload, options?)` → `browser.tabs.sendMessage(tabId, { type, payload }, options?)`
- `onMessage(type, handler)` → `type`が一致するメッセージを`handler(payload, sender)`へ振り分ける`runtime.onMessage`リスナー登録と解除関数を返すコード。戻り値またはPromiseの解決値はレスポンスとして送信され、`sender`もそのまま渡されます。

#### injectScript/unlistedScript
`unlistedScripts`にスクリプト名とソースを指定すると、`content_scripts`には登録せず、拡張機能のリソースとしてビルドできます。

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

未列挙スクリプト側は`defineUnlistedScript`で定義できます。

```ts
import { defineUnlistedScript } from '@taisan11/vite-plugin-webext/inject-script'

export default defineUnlistedScript(() => {
  console.log('running in the page')
})
```

content scriptから`injectScript('mainWorld')`を呼ぶと、生成ファイルをページのmain worldに注入します。`.js`は省略できます。

```ts
import { injectScript } from '@taisan11/vite-plugin-webext/inject-script'

await injectScript('mainWorld')
await injectScript('mainWorld', { keepInDom: true })
```

`injectScript`は対象スクリプトを自動で`web_accessible_resources`に登録します。ハッシュ付きの実際のファイル名はViteのbuild manifestから解決されます。単一スクリプトでも`unlistedScripts: { main: 'src/main-world.ts' }`のオブジェクト形式で指定します。

`keepInDom`は読み込み後もscript要素をDOMに残します。`modifyScript`はappend前にscript要素を変更できます。content scriptと未列挙スクリプトは共有JS importが残らないよう個別にバンドルされます。

## 貢献者向け
### 開発方法
リポジトリをcloneし、依存関係をインストールします。

```bash
bun install
```

型チェックとテストを実行します。

```bash
bun run typecheck
bun run test
```

ドキュメントはVitePressで確認できます。

```bash
bun run docs:dev
```

プラグイン本体をwatchビルドする場合:

```bash
bun run build:watch
```

### ビルド方法
`tsdown`でJSと型定義を生成します。

```bash
bun run build
```

成果物は`dist/`に出力されます。`build`は`tsdown --dts`を実行します。

## LICENSE
MIT
