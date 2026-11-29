import { describe, it, expect } from 'vitest'
import { parseSync } from 'rolldown/utils'
import {
  hasApiNamespaceAccess,
  hasUnavailableApiAccess,
  CHROME_ONLY_APIS,
  FIREFOX_ONLY_APIS,
  resolveApiNamespace,
  rewriteApiNamespaces,
} from '../browser/api-transform.ts'

const parse = (source: string) => parseSync('test.ts', source).program

describe('hasApiNamespaceAccess', () => {
  it('should detect browser namespace access', () => {
    expect(hasApiNamespaceAccess('browser.runtime.sendMessage()')).toBe(true)
    expect(hasApiNamespaceAccess('browser?.runtime.sendMessage()')).toBe(true)
  })

  it('should detect chrome namespace access', () => {
    expect(hasApiNamespaceAccess('chrome.runtime.sendMessage()')).toBe(true)
  })

  it('should detect bare namespace references', () => {
    expect(hasApiNamespaceAccess('const api = browser')).toBe(true)
    expect(hasApiNamespaceAccess('const { runtime } = chrome')).toBe(true)
  })

  it('should return false for no namespace access', () => {
    expect(hasApiNamespaceAccess('console.log("hello")')).toBe(false)
    expect(hasApiNamespaceAccess('const x = 1')).toBe(false)
  })
})

describe('hasUnavailableApiAccess', () => {
  it('should detect specific API access', () => {
    expect(hasUnavailableApiAccess('browser.offscreen', 'offscreen', parse)).toBe(true)
    expect(hasUnavailableApiAccess('chrome.theme', 'theme', parse)).toBe(true)
  })

  it('should return false for no specific API access', () => {
    expect(hasUnavailableApiAccess('browser.runtime', 'offscreen', parse)).toBe(false)
  })

  it('should ignore API names in comments and strings', () => {
    const source = `
      // chrome.offscreen is not used
      const label = 'chrome.offscreen'
      console.log(label, browser.runtime.id)
    `
    expect(hasUnavailableApiAccess(source, 'offscreen', parse)).toBe(false)
  })

  it('should ignore shadowed namespace objects', () => {
    const source = `
      function run(browser: { offscreen: string }) {
        return browser.offscreen
      }
      console.log(run({ offscreen: 'local' }))
    `
    expect(hasUnavailableApiAccess(source, 'offscreen', parse)).toBe(false)
  })
})

describe('API availability lists', () => {
  it('should have no overlapping APIs between chrome-only and firefox-only lists', () => {
    const chromeSet = new Set<string>(CHROME_ONLY_APIS)
    const firefoxSet = new Set<string>(FIREFOX_ONLY_APIS)
    for (const api of chromeSet) {
      expect(firefoxSet.has(api)).toBe(false)
    }
    for (const api of firefoxSet) {
      expect(chromeSet.has(api)).toBe(false)
    }
  })

  it('should not list APIs that both browsers support', () => {
    expect(CHROME_ONLY_APIS).not.toContain('search')
    expect(CHROME_ONLY_APIS).not.toContain('topSites')
    expect(FIREFOX_ONLY_APIS).not.toContain('proxy')
  })
})

describe('rewriteApiNamespaces', () => {
  it('resolves the native namespace for each browser target', () => {
    expect(resolveApiNamespace('chrome')).toBe('chrome')
    expect(resolveApiNamespace('firefox')).toBe('browser')
  })

  it('rewrites browser member access to chrome', () => {
    const result = rewriteApiNamespaces('browser.runtime', parse, 'chrome')
    expect(result.count).toBe(1)
    expect(result.code).toBe('chrome.runtime')
  })

  it('rewrites bare and destructured references', () => {
    const source = `
      const { runtime } = browser
      const api = browser
      const current = chrome
      console.log(api.runtime, current.runtime)
    `
    const result = rewriteApiNamespaces(source, parse, 'browser')
    expect(result.code).toContain('const { runtime } = browser')
    expect(result.code).toContain('const api = browser')
    expect(result.code).toContain('const current = browser')
  })

  it('does not rewrite shadowed identifiers', () => {
    const source = `
      function run(browser: any) { return browser.runtime.id }
      {
        const chrome = { runtime: { id: 1 } }
        console.log(chrome.runtime.id)
      }
      console.log(browser.runtime.id)
    `
    const result = rewriteApiNamespaces(source, parse, 'chrome')
    expect(result.count).toBe(1)
    expect(result.code).toContain('function run(browser: any) { return browser.runtime.id }')
    expect(result.code).toContain('const chrome = { runtime: { id: 1 } }')
    expect(result.code).not.toContain('console.log(browser.runtime.id)')
  })

  it('preserves shorthand property keys', () => {
    const result = rewriteApiNamespaces('console.log({ browser })', parse, 'chrome')
    expect(result.code).toBe('console.log({ browser: chrome })')
  })

  it('ignores import bindings and type positions', () => {
    const source = `
      import { browser } from './browser-shim'
      const value: browser.Runtime = browser.runtime
      console.log(value)
    `
    const result = rewriteApiNamespaces(source, parse, 'chrome')
    expect(result.count).toBe(0)
    expect(result.code).toBe(source)
  })
})
