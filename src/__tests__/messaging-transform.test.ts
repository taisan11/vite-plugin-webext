import { describe, expect, it } from 'vitest'
import { parseSync } from 'rolldown/utils'
import { rewriteMessagingCalls } from '../messaging/transform.ts'

const parse = (source: string) => parseSync('test.ts', source).program as never

describe('rewriteMessagingCalls', () => {
  it('should return unchanged code when no messaging import', () => {
    const code = 'console.log("hello")'
    const result = rewriteMessagingCalls(code, (s) => ({ type: 'Program', body: [] }))
    expect(result.count).toBe(0)
    expect(result.code).toBe(code)
  })

  it('rewrites sendMessage and sendMessageToTab to native APIs', () => {
    const source = `
      import { sendMessage, sendMessageToTab } from '@taisan11/vite-plugin-webext/messaging'
      sendMessage('getProfile', { userId: '42' }, { includeTlsChannelId: true })
      sendMessageToTab(1, 'getProfile', { userId: '42' })
    `
    const result = rewriteMessagingCalls(source, parse, { apiNamespace: 'chrome' })
    expect(result.count).toBe(2)
    expect(result.code).toContain(
      "chrome.runtime.sendMessage({ type: 'getProfile', payload: { userId: '42' } }, { includeTlsChannelId: true })",
    )
    expect(result.code).toContain(
      "chrome.tabs.sendMessage(1, { type: 'getProfile', payload: { userId: '42' } })",
    )
  })

  it('rewrites onMessage to a native listener with typed routing', () => {
    const source = `
      import { onMessage as listen } from '@taisan11/vite-plugin-webext/messaging'
      listen('getProfile', async (payload) => ({ name: payload.userId }))
    `
    const result = rewriteMessagingCalls(source, parse, { apiNamespace: 'browser' })
    expect(result.count).toBe(1)
    expect(result.code).toContain('browser.runtime.onMessage.addListener(listener)')
    expect(result.code).toContain('browser.runtime.onMessage.removeListener(listener)')
    expect(result.code).toContain("if (!message || typeof message !== 'object' || message.type !== type) return")
    expect(result.code).toContain("console.error('[vite-plugin-webext] Message handler failed:', error)")
    expect(result.code).not.toContain("listen('getProfile'")
  })

  it('supports namespace imports for all messaging helpers', () => {
    const source = `
      import * as messaging from '@taisan11/vite-plugin-webext/messaging'
      messaging.onMessage('ping', () => 'pong')
      messaging.sendMessage('ping', {})
    `
    const result = rewriteMessagingCalls(source, parse, { apiNamespace: 'chrome' })
    expect(result.count).toBe(2)
    expect(result.code).toContain('chrome.runtime.onMessage.addListener')
    expect(result.code).toContain("chrome.runtime.sendMessage({ type: 'ping', payload: {} })")
  })

  it('leaves unsupported spread calls untouched', () => {
    const source = `
      import { onMessage } from '@taisan11/vite-plugin-webext/messaging'
      onMessage(...args)
    `
    const result = rewriteMessagingCalls(source, parse, { apiNamespace: 'chrome' })
    expect(result.count).toBe(0)
    expect(result.code).toBe(source)
  })
})
