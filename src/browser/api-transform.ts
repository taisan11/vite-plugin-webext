import {
  createMagicString,
  finishMagicStringTransform,
  type MagicStringLike,
  type MagicStringMap,
  type MagicStringOptions,
} from '../magic-string.ts'
import { walkGlobalIdentifierReferences, rewriteGlobalIdentifiers } from '../utils/scope-rewrite.ts'
import type { AstNode } from '../utils/ast.ts'

type BrowserTarget = 'chrome' | 'firefox'

export type ApiNamespace = 'browser' | 'chrome'

const API_NAMESPACES = new Set(['browser', 'chrome'])

/**
 * Curated list of APIs that are only available in Chrome. Keep this list
 * conservative: a false positive breaks an otherwise valid cross-browser build.
 */
export const CHROME_ONLY_APIS = [
  'offscreen',
  'enterprise',
  'documentScan',
  'gcm',
  'instanceID',
  'loginState',
  'platformKeys',
  'printingMetrics',
  'readingList',
  'smartCardProviderPrivate',
  'systemLog',
  'ttsEngine',
  'vpnProvider',
  'wallpaper',
  'webAuthenticationProxy',
] as const

/**
 * Curated list of APIs that are only available in Firefox. `menus` is included
 * because Chrome exposes its equivalent as `contextMenus`, not `menus`.
 */
export const FIREFOX_ONLY_APIS = [
  'theme',
  'browserSettings',
  'captivePortal',
  'dns',
  'find',
  'geckoProfiler',
  'menus',
  'normandyAddonStudy',
  'pkcs11',
  'telemetry',
] as const

/** Fast pre-check. Bare references such as `const api = browser` are included. */
export function hasApiNamespaceAccess(code: string): boolean {
  return /\b(?:browser|chrome)\b/.test(code)
}

export function hasUnavailableApiAccess(
  code: string,
  api: string,
  parse: (source: string) => unknown,
): boolean {
  const pattern = new RegExp(`(?:browser|chrome)\\??\\s*\\.\\s*${escapeRe(api)}\\b`)
  if (!pattern.test(code)) return false

  let found = false
  const ast = parse(code) as AstNode
  walkGlobalIdentifierReferences(ast, API_NAMESPACES, ({ parent, key, shorthand }) => {
    if (found || shorthand) return
    if (parent.type !== 'MemberExpression' && parent.type !== 'OptionalMemberExpression') return
    if (key !== 'object' || parent.computed) return
    const property = parent.property as AstNode | undefined
    if (property?.type === 'Identifier' && property.name === api) found = true
  })
  return found
}

export function resolveApiNamespace(browser: BrowserTarget): ApiNamespace {
  return browser === 'chrome' ? 'chrome' : 'browser'
}

export function rewriteApiNamespaces(
  code: string,
  parse: (source: string) => unknown,
  targetNamespace: ApiNamespace,
  options: MagicStringOptions = {},
): {
  count: number
  code: string | MagicStringLike
  map: MagicStringMap | null
} {
  const ast = parse(code) as AstNode
  const magic = createMagicString(code, options)
  const sources = new Set([...API_NAMESPACES].filter((name) => name !== targetNamespace))
  const count = rewriteGlobalIdentifiers(ast, sources, targetNamespace, magic)

  return {
    count,
    ...finishMagicStringTransform(code, magic, count, options),
  }
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
