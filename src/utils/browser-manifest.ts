import type { BrowserTarget } from '../types/browser.ts'
import type { ManifestConfig, WebExtensionManifest } from '../types/manifest.ts'

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Resolve browser-specific manifest overrides into the final manifest for the
 * target browser. The `chrome` / `firefox` blocks are stripped from the output
 * and deep-merged into the shared manifest.
 */
export function resolveBrowserManifest(
  manifest: ManifestConfig,
  browser: BrowserTarget,
): WebExtensionManifest {
  const { chrome, firefox, ...base } = manifest
  const override = browser === 'chrome' ? chrome : firefox
  if (
    override !== undefined &&
    (typeof override !== 'object' || override === null || Array.isArray(override))
  ) {
    throw new Error(`[vite-plugin-webext] manifest.${browser} must be an object.`)
  }

  const baseObject = cloneValue(base) as Record<string, unknown>
  const resolved = override === undefined
    ? baseObject
    : mergeObjects(baseObject, override as Record<string, unknown>)
  return resolved as unknown as WebExtensionManifest
}

function mergeObjects(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(base)) {
    if (!UNSAFE_KEYS.has(key)) result[key] = value
  }
  for (const [key, value] of Object.entries(override)) {
    if (UNSAFE_KEYS.has(key) || value === undefined) continue
    const current = result[key]
    result[key] = isPlainObject(current) && isPlainObject(value)
      ? mergeObjects(current, value)
      : cloneValue(value)
  }
  return result
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (!isPlainObject(value)) return value
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!UNSAFE_KEYS.has(key)) result[key] = cloneValue(entry)
  }
  return result
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
