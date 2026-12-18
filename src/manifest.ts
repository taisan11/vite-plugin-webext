import type { BrowserTarget } from './types/browser.ts'
import type { ManifestConfig } from './types/manifest.ts'

export type ManifestFactory = (browser: BrowserTarget) => ManifestConfig

export function defineManifest(manifest: ManifestConfig): ManifestConfig
export function defineManifest(factory: ManifestFactory): ManifestFactory
export function defineManifest(value: ManifestConfig | ManifestFactory): ManifestConfig | ManifestFactory {
  return value
}
