import { describe, expect, it } from 'vitest'
import type { ManifestConfig } from '../types/manifest.ts'
import { resolveBrowserManifest } from '../utils/browser-manifest.ts'

describe('resolveBrowserManifest', () => {
  it('deep-merges the target browser block and strips override keys', () => {
    const manifest: ManifestConfig = {
      manifest_version: 3,
      name: 'Test',
      version: '1.0.0',
      action: { default_popup: 'src/popup.html', default_title: 'Shared' },
      permissions: ['storage'],
      chrome: {
        minimum_chrome_version: '120',
        action: { default_title: 'Chrome' },
        permissions: ['storage', 'tabs'],
      },
      firefox: {
        browser_specific_settings: { gecko: { id: 'test@example.com' } },
        action: { default_title: 'Firefox' },
      },
    }

    const chrome = resolveBrowserManifest(manifest, 'chrome')
    expect(chrome).toEqual({
      manifest_version: 3,
      name: 'Test',
      version: '1.0.0',
      action: { default_popup: 'src/popup.html', default_title: 'Chrome' },
      permissions: ['storage', 'tabs'],
      minimum_chrome_version: '120',
    })
    expect('chrome' in chrome).toBe(false)
    expect('firefox' in chrome).toBe(false)

    const firefox = resolveBrowserManifest(manifest, 'firefox')
    expect(firefox).toEqual({
      manifest_version: 3,
      name: 'Test',
      version: '1.0.0',
      action: { default_popup: 'src/popup.html', default_title: 'Firefox' },
      permissions: ['storage'],
      browser_specific_settings: { gecko: { id: 'test@example.com' } },
    })
  })

  it('does not mutate the source manifest or share nested references', () => {
    const manifest: ManifestConfig = {
      manifest_version: 3,
      name: 'Test',
      version: '1.0.0',
      action: { default_title: 'Shared' },
      chrome: { action: { default_title: 'Chrome' } },
    }
    const chrome = resolveBrowserManifest(manifest, 'chrome')
    chrome.action!.default_title = 'Mutated'
    expect(manifest.action?.default_title).toBe('Shared')
    expect(manifest.chrome?.action?.default_title).toBe('Chrome')
  })

  it('rejects a non-object browser override', () => {
    const manifest = {
      manifest_version: 3,
      name: 'Test',
      version: '1.0.0',
      chrome: ['invalid'],
    } as unknown as ManifestConfig
    expect(() => resolveBrowserManifest(manifest, 'chrome')).toThrow('manifest.chrome must be an object')
  })
})
