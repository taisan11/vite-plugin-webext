import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import type { Plugin } from 'vite'
import { bundleStandaloneScripts } from './standalone.ts'
import { startDevBuild, type DevBuildWatcher } from './dev.ts'
import {
  CHROME_ONLY_APIS,
  FIREFOX_ONLY_APIS,
  hasApiNamespaceAccess,
  hasUnavailableApiAccess,
  resolveApiNamespace,
  rewriteApiNamespaces,
} from './browser/api-transform.ts'
import {
  normalizeLocaleCode,
  prepareI18nArtifacts,
  resolveI18nOptions,
  rewriteI18nTCalls,
  transformLocaleEntriesToMessagesJson,
  type I18nOptions,
  type LocaleEntryData,
} from './i18n/transform.ts'
import { createMagicString, type MagicStringLike } from './magic-string.ts'
import { rewriteMessagingCalls } from './messaging/transform.ts'
import type { BrowserTarget } from './types/browser.ts'
import type { ManifestConfig, WebExtensionManifest } from './types/manifest.ts'
import type { ManifestFactory } from './manifest.ts'
import { resolveBrowserManifest } from './utils/browser-manifest.ts'
import { mergeBuildInputs } from './utils/build-inputs.ts'
import {
  createOutputPathResolver,
  readBuildManifest,
  resolveExtensionManifestPaths,
} from './utils/build-manifest.ts'
import { collectManifestInputs } from './utils/manifest-inputs.ts'
import { normalizePath } from './utils/path.ts'
import {
  collectUnlistedScriptInputs,
  normalizeUnlistedScriptName,
  resolveUnlistedScriptManifest,
  type UnlistedScripts,
} from './utils/unlisted-scripts.ts'

export { defineManifest } from './manifest.ts'
export type { ManifestFactory } from './manifest.ts'
export type { BrowserTarget } from './types/browser.ts'
export type * from './types/manifest.ts'

const UNLISTED_SCRIPT_PATHS_PLACEHOLDER = '__VITE_PLUGIN_WEBEXT_UNLISTED_SCRIPT_PATHS__'
const execFileAsync = promisify(execFile)

export interface WebExtOptions {
  /** Fallback target when mode is not chrome / firefox (or their -zip modes). */
  defaultBrowser?: BrowserTarget
  /**
   * Required extension manifest, or a factory receiving the browser target.
   * Use the `chrome` / `firefox` blocks for browser-specific overrides.
   */
  manifest: ManifestConfig | ManifestFactory
  /** How to handle unavailable browser APIs. Default: 'error'. Independent of staticTransform. */
  unavailableApi?: 'error' | 'warn' | 'ignore'
  /**
   * Rewrite browser.* / chrome.* namespaces to the target browser. Default: true.
   * This does not disable i18n or messaging helper transforms, or API validation.
   */
  staticTransform?: boolean
  /** Generate locale message types and transform i18n helpers. Default: disabled. */
  i18n?: boolean | I18nOptions
  /** Named scripts built as web-accessible resources for injectScript(name). */
  unlistedScripts?: UnlistedScripts
}

export { defineUnlistedScript, injectScript } from './inject-script.ts'
export type {
  InjectScriptOptions,
  InjectScriptResult,
  InjectedScriptElement,
  UnlistedScriptDefinition,
} from './inject-script.ts'
export type { UnlistedScripts } from './utils/unlisted-scripts.ts'

interface TransformContextLike {
  parse(source: string): unknown
  warn(message: string): void
  error(message: string): never
}

interface TransformPipelineContext {
  ctx: TransformContextLike
  code: string
  id: string
  parse: (source: string) => unknown
  magic?: MagicStringLike
  apiNamespace: 'browser' | 'chrome'
}

interface TransformPipelineResult {
  code: string | MagicStringLike
  map: { mappings: string } | null
}

export function webext(options: WebExtOptions): Plugin {
  if (!options?.manifest) {
    throw new Error('[vite-plugin-webext] webext({ manifest }) is required.')
  }
  const {
    defaultBrowser,
    manifest,
    unavailableApi = 'error',
    staticTransform = true,
    i18n,
    unlistedScripts = {},
  } = options
  const resolvedI18nOptions = resolveI18nOptions(i18n)
  const configuredUnlistedScripts = { ...unlistedScripts }

  let activeBrowser: BrowserTarget | null = null
  let sourceManifest: WebExtensionManifest
  let automaticInputs: Record<string, string> = {}
  let effectiveInputs: Record<string, string> = {}
  let localeMessageIds = new Set<string>()
  let localeEntries: LocaleEntryData[] = []
  let rootDir = process.cwd()
  let browserOutDir = path.resolve(rootDir, 'dist')
  let distRootDir = browserOutDir
  let viteManifestFileName = '.vite/manifest.json'
  let watchedPublicDir = ''
  let publicDir = ''
  let copyPublicDir = true
  let isBuild = false
  let isZipMode = false
  let writeBuild = true
  let buildSourcemap: boolean | 'inline' | 'hidden' = false
  let minifyScripts = false
  let devWatcher: DevBuildWatcher | undefined

  function runTransformPipeline(pipeline: TransformPipelineContext): TransformPipelineResult | null {
    const { ctx, code, id, parse, magic, apiNamespace } = pipeline
    const hasApi = hasApiNamespaceAccess(code)
    const hasI18n = resolvedI18nOptions.enabled && code.includes('vite-plugin-webext/i18n')
    const hasMessaging = code.includes('vite-plugin-webext/messaging')
    if (!hasApi && !hasI18n && !hasMessaging) return null

    const magicString = createMagicString(code, magic ? { magicString: magic } : {})
    let changes = 0

    if (hasApi) {
      const currentBrowser = requireBrowser(activeBrowser)
      const unavailableApis = currentBrowser === 'chrome' ? FIREFOX_ONLY_APIS : CHROME_ONLY_APIS
      for (const api of unavailableApis) {
        if (!hasUnavailableApiAccess(code, api, parse)) continue
        const message = `[vite-plugin-webext] API "${api}" is not available in ${currentBrowser}.\n  → ${id}`
        if (unavailableApi === 'error') ctx.error(message)
        else if (unavailableApi === 'warn') ctx.warn(message)
      }

      if (staticTransform) {
        changes += rewriteApiNamespaces(
          code,
          parse,
          resolveApiNamespace(currentBrowser),
          { magicString, returnMagicString: true },
        ).count
      }
    }

    if (hasI18n) {
      const rewritten = rewriteI18nTCalls(
        code,
        parse,
        localeMessageIds,
        { apiNamespace, magicString, returnMagicString: true },
      )
      if (rewritten.unknownIds.length > 0) {
        ctx.error(
          `[vite-plugin-webext] Unknown i18n message id(s): ${rewritten.unknownIds.join(', ')}\n` +
            `  → ${id}\n` +
            '  Define ids in src/locale/[localeName].ts using defineLocale({...}).',
        )
      }
      changes += rewritten.count
    }

    if (hasMessaging) {
      changes += rewriteMessagingCalls(
        code,
        parse,
        { apiNamespace, magicString, returnMagicString: true },
      ).count
    }

    if (changes === 0) return null
    if (magic) return { code: magic as unknown as string, map: null }

    return {
      code: magicString.toString(),
      map: (magicString.generateMap?.({ hires: true }) ?? null) as TransformPipelineResult['map'],
    }
  }

  const plugin: Plugin = {
    name: 'vite-plugin-webext',
    applyToEnvironment: (environment) => environment.name === 'client',

    config: {
      order: 'post',
      handler(config, env) {
        isBuild = env.command === 'build'
        isZipMode = isBuild && env.mode.endsWith('-zip') && parseBrowserMode(env.mode) !== null
        activeBrowser = resolveBrowserTarget(env.mode, defaultBrowser)
        rootDir = path.resolve(config.root ?? process.cwd())
        const resolvedManifest = typeof manifest === 'function' ? manifest(activeBrowser) : manifest
        sourceManifest = resolveUnlistedScriptManifest(
          resolveBrowserManifest(resolvedManifest, activeBrowser),
          Object.keys(configuredUnlistedScripts),
        )
        config.define = {
          ...config.define,
          'import.meta.env.BROWSER': JSON.stringify(activeBrowser),
          'import.meta.env.IS_FIREFOX': JSON.stringify(activeBrowser === 'firefox'),
          'import.meta.env.IS_CHROME': JSON.stringify(activeBrowser === 'chrome'),
          'import.meta.env.WEBEXT_UNLISTED_SCRIPT_PATHS': Object.keys(configuredUnlistedScripts).length
            ? UNLISTED_SCRIPT_PATHS_PLACEHOLDER
            : '{}',
        }
        config.build ??= {}
        config.build.outDir = withBrowserSubDir(config.build.outDir ?? 'dist', activeBrowser)
        config.build.manifest = buildManifestOption(config.build.manifest)
      },
    },

    configEnvironment: {
      order: 'post',
      handler(name, config) {
        if (name !== 'client') return
        config.build ??= {}
        config.build.manifest = buildManifestOption(config.build.manifest)
        config.build.rolldownOptions ??= {}
        if (Array.isArray(config.build.rolldownOptions.output)) {
          throw new Error('[vite-plugin-webext] A single output is required; build.rolldownOptions.output cannot be an array. Build each browser separately with --mode.')
        }
        const scripts = collectUnlistedScriptInputs(configuredUnlistedScripts, rootDir)
        automaticInputs = collectManifestInputs(sourceManifest, rootDir)
        for (const [name, source] of Object.entries(scripts)) {
          if (Object.hasOwn(automaticInputs, name) && automaticInputs[name] !== source) {
            throw new Error(`[vite-plugin-webext] Unlisted script name "${name}" conflicts with a manifest entry.`)
          }
          automaticInputs[name] = source
        }
        effectiveInputs = mergeBuildInputs(
          rootDir, automaticInputs, config.input, config.build.rolldownOptions.input,
        )
        // Use Vite's canonical input option. Do not deep-merge strings/arrays
        // into a named object or leave a second input option shadowing it.
        config.input = effectiveInputs
        delete config.build.rolldownOptions.input
      },
    },

    configResolved(config) {
      rootDir = config.root
      const build = config.environments.client!.build
      browserOutDir = path.resolve(rootDir, build.outDir)
      distRootDir = path.dirname(browserOutDir)
      watchedPublicDir = build.watch && build.copyPublicDir ? config.publicDir : ''
      publicDir = config.publicDir
      copyPublicDir = build.copyPublicDir
      viteManifestFileName = typeof build.manifest === 'string' ? normalizePath(build.manifest) : '.vite/manifest.json'
      writeBuild = build.write
      buildSourcemap = build.sourcemap
      minifyScripts = !!build.minify
    },

    async configureServer(server) {
      devWatcher = await startDevBuild(server, plugin, () => webext(options))
      server.config.logger.info(
        `[vite-plugin-webext] Load ${browserOutDir} as an unpacked extension. ` +
          'Changes are rebuilt automatically; reload the extension to apply them.',
      )
    },

    async buildStart() {
      if (watchedPublicDir && await directoryExists(watchedPublicDir)) this.addWatchFile(watchedPublicDir)
      // buildStart also runs for the dev server and for every watch rebuild.
      if (resolvedI18nOptions.enabled) {
        this.addWatchFile(path.resolve(rootDir, resolvedI18nOptions.localeDir))
        const prepared = await prepareI18nArtifacts(rootDir, resolvedI18nOptions)
        localeMessageIds = prepared.messageIds
        localeEntries = prepared.localeEntries
        sourceManifest = resolveManifestDefaultLocale(
          sourceManifest,
          localeEntries,
          resolvedI18nOptions.defaultLocale,
        )
      }
    },

    generateBundle: {
      order: 'post',
      async handler(_, bundle) {
        const viteManifest = readBuildManifest(bundle, viteManifestFileName)
        const resolver = createOutputPathResolver(
          viteManifest, rootDir, automaticInputs, effectiveInputs, bundle,
          copyPublicDir ? publicDir : false,
        )
        const resolveOutput = resolver.resolve
        const scriptPaths = new Map<string, string>()
        for (const [name, source] of Object.entries(configuredUnlistedScripts)) {
          const output = resolveOutput(source)
          if (bundle[output]?.type !== 'chunk') {
            throw new Error(`[vite-plugin-webext] Could not resolve unlisted script "${name}" in the Vite build manifest.`)
          }
          scriptPaths.set(normalizeUnlistedScriptName(name), output)
        }
        const extensionManifest = resolveExtensionManifestPaths(sourceManifest, (source) => {
          const name = source.endsWith('.js') ? source.slice(0, -3) : source
          return scriptPaths.get(name) ?? resolveOutput(source)
        })
        if (bundle['manifest.json']) {
          this.error('[vite-plugin-webext] manifest.json is reserved for the extension manifest. Remove the duplicate output.')
        }
        this.emitFile({
          type: 'asset', fileName: 'manifest.json', source: `${JSON.stringify(extensionManifest, null, 2)}\n`,
        })
        await emitMissingManifestAssets(this, rootDir, publicDir, resolver.missing)
        const replacement = JSON.stringify(Object.fromEntries(scriptPaths))
        for (const output of Object.values(bundle)) {
          if (output.type === 'chunk' && output.code.includes(UNLISTED_SCRIPT_PATHS_PLACEHOLDER)) {
            output.code = output.code.replaceAll(UNLISTED_SCRIPT_PATHS_PLACEHOLDER, replacement)
          }
        }
        const standalone = new Map<string, 'classic' | 'module'>([...scriptPaths.values()].map((file) => [file, 'module']))
        for (const content of extensionManifest.content_scripts ?? []) {
          for (const file of content.js ?? []) standalone.set(file, 'classic')
        }
        const background = extensionManifest.background
        if (background && background.type !== 'module') {
          if ('service_worker' in background) standalone.set(background.service_worker, 'classic')
          else for (const file of background.scripts ?? []) standalone.set(file, 'classic')
        }
        await bundleStandaloneScripts(bundle, standalone, requireBrowser(activeBrowser), buildSourcemap, minifyScripts)
        for (const entry of Object.values(viteManifest)) {
          if (standalone.has(entry.file)) {
            delete entry.imports
            delete entry.dynamicImports
          }
        }
        const manifestAsset = bundle[viteManifestFileName]!
        if (manifestAsset.type === 'asset') manifestAsset.source = JSON.stringify(viteManifest, null, 2)
        if (resolvedI18nOptions.enabled) {
          for (const [locale, messages] of Object.entries(transformLocaleEntriesToMessagesJson(localeEntries))) {
            this.emitFile({
              type: 'asset', fileName: `_locales/${locale}/messages.json`, source: `${JSON.stringify(messages, null, 2)}\n`,
            })
          }
        }
      },
    },

    transform(code, id, meta) {
      if (id.includes('node_modules')) return null
      const nativeMagicString = getNativeMagicString(meta)
      const result = runTransformPipeline({
        ctx: this, code, id,
        parse: (source) => this.parse(source),
        magic: nativeMagicString ?? undefined,
        // Helpers always target native APIs, even when namespace rewriting is off.
        apiNamespace: resolveApiNamespace(requireBrowser(activeBrowser)),
      })
      if (!result) return null
      return { code: (nativeMagicString ?? result.code) as string, map: result.map }
    },

    async closeServer() {
      await devWatcher?.close()
      devWatcher = undefined
    },

    async closeBundle() {
      if (!isBuild || !isZipMode || !writeBuild) return
      if (!await directoryExists(browserOutDir)) {
        this.warn(`[vite-plugin-webext] Skipping zip artifacts because "${browserOutDir}" does not exist.`)
        return
      }
      const currentBrowser = requireBrowser(activeBrowser)
      const version = sourceManifest.version.replace(/[^A-Za-z0-9._-]/g, '_')
      await fs.mkdir(distRootDir, { recursive: true })
      const sourceZipPath = path.join(distRootDir, `${currentBrowser}-${version}-source.zip`)
      const browserZipPath = path.join(distRootDir, `${currentBrowser}.zip`)
      await createSourceZip(rootDir, sourceZipPath, [browserOutDir])
      await createDirectoryZip(browserOutDir, browserZipPath)
    },
  }
  return plugin
}

function resolveManifestDefaultLocale(
  manifest: WebExtensionManifest,
  entries: LocaleEntryData[],
  configuredDefault: string | undefined,
): WebExtensionManifest {
  const available = new Set(entries.map((entry) => entry.locale))
  if (available.size === 0) return manifest

  const manifestDefault = normalizeLocaleCode(manifest.default_locale)
  const optionDefault = normalizeLocaleCode(configuredDefault)
  if (manifestDefault && optionDefault && manifestDefault !== optionDefault) {
    throw new Error(
      `[vite-plugin-webext] manifest.default_locale ("${manifestDefault}") and i18n.defaultLocale ("${optionDefault}") disagree.`,
    )
  }

  const fallback = manifestDefault ?? optionDefault
  if (!fallback) {
    if (available.size === 1) {
      const [onlyLocale] = available
      return { ...manifest, default_locale: onlyLocale }
    }
    throw new Error(
      '[vite-plugin-webext] i18n is enabled but no default locale is configured. ' +
        'Set manifest.default_locale or i18n.defaultLocale. ' +
        `Available locales: ${[...available].sort().join(', ')}.`,
    )
  }

  if (!available.has(fallback)) {
    throw new Error(
      `[vite-plugin-webext] Default locale "${fallback}" does not match any locale source file. ` +
        `Available locales: ${[...available].sort().join(', ')}.`,
    )
  }

  return manifest.default_locale === fallback ? manifest : { ...manifest, default_locale: fallback }
}

function resolveBrowserTarget(mode: string, defaultBrowser?: BrowserTarget): BrowserTarget {
  const target = parseBrowserMode(mode) ?? defaultBrowser
  if (target) return target
  throw new Error(
    '[vite-plugin-webext] Could not resolve browser target. Use --mode chrome|firefox or webext({ defaultBrowser, manifest }).',
  )
}

function parseBrowserMode(mode: string): BrowserTarget | null {
  const browser = mode.endsWith('-zip') ? mode.slice(0, -4) : mode
  return browser === 'chrome' || browser === 'firefox' ? browser : null
}

function requireBrowser(browser: BrowserTarget | null): BrowserTarget {
  if (!browser) throw new Error('[vite-plugin-webext] Browser target is not resolved.')
  return browser
}

function buildManifestOption(option: boolean | string | undefined): true | string {
  if (typeof option !== 'string') return true
  if (path.posix.normalize(normalizePath(option)) === 'manifest.json') {
    throw new Error('[vite-plugin-webext] build.manifest cannot be "manifest.json"; that path is reserved for the extension manifest.')
  }
  return option
}

const BUILDABLE_MANIFEST_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.html', '.htm', '.css',
])

interface ManifestAssetContext {
  error(message: string): never
  warn(message: string): void
  emitFile(file: { type: 'asset'; fileName: string; source: Uint8Array | string }): unknown
}

/**
 * Copy manifest resources that are static files (icons, schemas, rule files)
 * and report resources that should have been produced by the bundler.
 */
async function emitMissingManifestAssets(
  context: ManifestAssetContext,
  root: string,
  publicDir: string,
  missing: Set<string>,
) {
  for (const relativePath of missing) {
    if (relativePath === 'manifest.json') {
      context.warn('[vite-plugin-webext] Ignoring a manifest resource named "manifest.json"; that path is reserved.')
      continue
    }

    const publicFile = await resolveAssetFile(publicDir, relativePath)
    if (publicFile) {
      await emitAssetFile(context, relativePath, publicFile)
      continue
    }

    const extension = path.posix.extname(relativePath).toLowerCase()
    if (BUILDABLE_MANIFEST_EXTENSIONS.has(extension)) {
      context.error(
        `[vite-plugin-webext] Could not resolve manifest resource "${relativePath}" in the build output. ` +
          'Add it as an entry, import it from a bundled script, or move it to public/.',
      )
      continue
    }

    const rootFile = await resolveAssetFile(root, relativePath)
    if (!rootFile) {
      context.warn(
        `[vite-plugin-webext] Manifest resource "${relativePath}" was not found in the build output or on disk.`,
      )
      continue
    }
    await emitAssetFile(context, relativePath, rootFile)
  }
}

async function emitAssetFile(context: ManifestAssetContext, fileName: string, absolutePath: string) {
  const content = await fs.readFile(absolutePath)
  context.emitFile({
    type: 'asset',
    fileName,
    source: new Uint8Array(content),
  })
}

async function resolveAssetFile(directory: string, relativePath: string): Promise<string | null> {
  if (!directory) return null
  const absolutePath = path.resolve(directory, relativePath)
  const relative = path.relative(directory, absolutePath)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null

  try {
    const stat = await fs.stat(absolutePath)
    return stat.isFile() ? absolutePath : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function getNativeMagicString(meta: unknown): MagicStringLike | null {
  if (!meta || typeof meta !== 'object') return null
  const candidate = (meta as { magicString?: Partial<MagicStringLike> }).magicString
  return candidate && typeof candidate.overwrite === 'function' && typeof candidate.slice === 'function' && typeof candidate.toString === 'function'
    ? candidate as MagicStringLike
    : null
}

function withBrowserSubDir(outDir: string, browser: BrowserTarget): string {
  return path.basename(outDir) === browser ? outDir : path.join(outDir, browser)
}

async function createSourceZip(
  rootDirectory: string,
  outputPath: string,
  excludedDirectories: string[] = [],
) {
  const absoluteOutput = path.resolve(outputPath)
  const excludedRoots = excludedDirectories.map((directory) => path.resolve(directory))
  const isExcludedAbsolute = (absolutePath: string) =>
    excludedRoots.some((directory) =>
      absolutePath === directory || absolutePath.startsWith(`${directory}${path.sep}`),
    )

  const gitFiles = await listGitSourceFiles(rootDirectory)
  if (gitFiles) {
    const entries: Array<{ name: string; data: Uint8Array<ArrayBuffer> }> = []
    for (const file of gitFiles) {
      const relativePath = normalizePath(file)
      if (isExcludedSourcePath(relativePath)) continue
      const absolutePath = path.resolve(rootDirectory, relativePath)
      if (absolutePath === absoluteOutput || isExcludedAbsolute(absolutePath)) continue
      const stat = await fs.lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (!stat?.isFile()) continue
      const content = await fs.readFile(absolutePath)
      entries.push({
        name: relativePath,
        data: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
      })
    }
    await writeZip(outputPath, entries)
    return
  }

  const entries = await collectZipEntries(
    rootDirectory,
    rootDirectory,
    (relativePath) =>
      !isExcludedSourcePath(relativePath) &&
      !isExcludedAbsolute(path.resolve(rootDirectory, relativePath)),
  )
  await writeZip(outputPath, entries)
}

async function listGitSourceFiles(rootDirectory: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'],
      { cwd: rootDirectory, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    )
    return String(stdout).split('\0').filter(Boolean)
  } catch {
    // Not a Git repository (or Git is unavailable): fall back to a denylist.
    return null
  }
}

async function createDirectoryZip(directory: string, outputPath: string) {
  const entries = await collectZipEntries(directory, directory, () => true)
  await writeZip(outputPath, entries)
}

async function directoryExists(directory: string): Promise<boolean> {
  try {
    return (await fs.stat(directory)).isDirectory()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function collectZipEntries(
  rootDirectory: string,
  currentDirectory: string,
  shouldInclude: (relativePath: string, isDirectory: boolean) => boolean,
): Promise<Array<{ name: string; data: Uint8Array<ArrayBuffer> }>> {
  const results: Array<{ name: string; data: Uint8Array<ArrayBuffer> }> = []
  for (const entry of await fs.readdir(currentDirectory, { withFileTypes: true })) {
    const absolutePath = path.join(currentDirectory, entry.name)
    const relativePath = path.relative(rootDirectory, absolutePath)
    if (!shouldInclude(relativePath, entry.isDirectory())) continue
    if (entry.isDirectory()) {
      results.push(...await collectZipEntries(rootDirectory, absolutePath, shouldInclude))
    } else if (entry.isFile()) {
      const content = await fs.readFile(absolutePath)
      results.push({ name: normalizePath(relativePath), data: new Uint8Array(content.buffer, content.byteOffset, content.byteLength) })
    }
  }
  return results
}

async function writeZip(outputPath: string, entries: Array<{ name: string; data: Uint8Array<ArrayBuffer> }>) {
  const writer = new Uint8ArrayWriter()
  const zipWriter = new ZipWriter(writer)
  for (const entry of entries) await zipWriter.add(entry.name, new Uint8ArrayReader(entry.data))
  await fs.writeFile(outputPath, Buffer.from(await zipWriter.close()))
}

const SOURCE_ZIP_EXCLUDED_SEGMENTS = new Set([
  'node_modules', 'dist', 'out', 'coverage', '.git', '.hg', '.svn', '.copilot',
  '.cache', '.turbo', '.next', '.nuxt', '.svelte-kit', '.vercel', '.netlify',
  '.parcel-cache', '.vite', '.vitepress', '.idea', '.vscode',
])

const SOURCE_ZIP_EXCLUDED_NAMES = [
  /^\.env(?:\..*)?$/,
  /^\.npmrc$/,
  /^\.netrc$/,
  /^\.yarnrc(?:\..*)?$/,
  /^\.git-credentials$/,
  /^\.htpasswd$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/,
  /\.(?:pem|key|p12|pfx|keystore)$/i,
  /\.(?:zip|tgz|log)$/i,
  /^\.DS_Store$/,
]

function isExcludedSourcePath(relativePath: string): boolean {
  const normalized = normalizePath(relativePath)
  const segments = normalized.split('/')
  if (segments.some((segment) => SOURCE_ZIP_EXCLUDED_SEGMENTS.has(segment))) return true
  const name = segments[segments.length - 1] ?? ''
  return SOURCE_ZIP_EXCLUDED_NAMES.some((pattern) => pattern.test(name))
}
