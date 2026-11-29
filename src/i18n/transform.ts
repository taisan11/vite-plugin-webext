import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parseSync } from 'rolldown/utils'
import {
  createMagicString,
  finishMagicStringTransform,
  type MagicStringLike,
  type MagicStringMap,
  type MagicStringOptions,
} from '../magic-string.ts'
import type { ApiNamespace } from '../browser/api-transform.ts'
import { walkAst, type AstNode } from '../utils/ast.ts'
import { normalizePath } from '../utils/path.ts'

const DEFAULT_LOCALE_DIR = 'src/locale'
const DEFAULT_DTS_NAME = 'webext-i18n.d.ts'
const LOCALE_SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const I18N_IMPORT_SOURCES = new Set([
  '@taisan11/vite-plugin-webext/i18n',
  '@taisan11/vite-plugin-webext/src/i18n',
])

export interface I18nOptions {
  enabled?: boolean
  localeDir?: string
  /** Locale used when the manifest does not define `default_locale`. */
  defaultLocale?: string
}

export interface ResolvedI18nOptions {
  enabled: boolean
  localeDir: string
  generatedDtsPath: string
  defaultLocale?: string
}

interface RewriteI18nResult {
  count: number
  unknownIds: string[]
  code: string | MagicStringLike
  map: MagicStringMap | null
}

interface RewriteI18nOptions extends MagicStringOptions {
  apiNamespace?: ApiNamespace
}

export function resolveI18nOptions(i18n?: boolean | I18nOptions): ResolvedI18nOptions {
  if (i18n === false || i18n == null) {
    return {
      enabled: false,
      localeDir: DEFAULT_LOCALE_DIR,
      generatedDtsPath: normalizePath(path.join(DEFAULT_LOCALE_DIR, DEFAULT_DTS_NAME)),
    }
  }

  if (i18n === true) {
    return {
      enabled: true,
      localeDir: DEFAULT_LOCALE_DIR,
      generatedDtsPath: normalizePath(path.join(DEFAULT_LOCALE_DIR, DEFAULT_DTS_NAME)),
    }
  }

  const localeDir = normalizePath(i18n.localeDir?.trim() || DEFAULT_LOCALE_DIR)
  return {
    enabled: i18n.enabled ?? true,
    localeDir,
    generatedDtsPath: normalizePath(path.join(localeDir, DEFAULT_DTS_NAME)),
    defaultLocale: normalizeLocaleCode(i18n.defaultLocale),
  }
}

export function normalizeLocaleCode(locale: string | undefined): string | undefined {
  const normalized = locale?.trim().replace(/-/g, '_')
  return normalized || undefined
}

export async function prepareI18nArtifacts(
  rootDir: string,
  options: ResolvedI18nOptions,
): Promise<{ messageIds: Set<string>; localeEntries: LocaleEntryData[] }> {
  const localeDir = path.resolve(rootDir, options.localeDir)
  const localeFiles = await readLocaleFiles(localeDir)
  if (localeFiles.length === 0) {
    throw new Error(
      `[vite-plugin-webext] i18n is enabled, but no locale source files were found in "${options.localeDir}". ` +
        'Create src/locale/[localeName].ts and export defineLocale({...}).',
    )
  }

  const messageIds = new Set<string>()
  const localeEntries: LocaleEntryData[] = []
  for (const filePath of localeFiles) {
    const source = await fs.readFile(filePath, 'utf8')
    const program = parseLocaleProgram(source, filePath)
    for (const id of extractDefineLocaleMessageIdsFromProgram(program, filePath)) {
      messageIds.add(id)
    }
    const localeCode = extractLocaleCodeFromFilePath(filePath)
    const entry = extractDefineLocaleEntryFromProgram(program, localeCode, filePath)
    if (entry) {
      localeEntries.push(entry)
    }
  }

  const generatedDtsPath = path.resolve(rootDir, options.generatedDtsPath)
  const generatedDts = renderLocaleMessageIdDts(messageIds)
  const existingDts = await fs.readFile(generatedDtsPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (existingDts !== generatedDts) {
    await fs.mkdir(path.dirname(generatedDtsPath), { recursive: true })
    await fs.writeFile(generatedDtsPath, generatedDts)
  }

  return { messageIds, localeEntries }
}

export function rewriteI18nTCalls(
  code: string,
  parse: (source: string) => unknown,
  messageIds: Set<string>,
  options: RewriteI18nOptions = {},
): RewriteI18nResult {
  if (!hasI18nImport(code)) {
    return { count: 0, unknownIds: [], code, map: null }
  }

  const ast = parse(code) as AstNode
  const callTargets = collectImportedTCallTargets(ast)
  if (callTargets.direct.size === 0 && callTargets.namespaces.size === 0) {
    return { count: 0, unknownIds: [], code, map: null }
  }

  const magic = createMagicString(code, options)
  let count = 0
  const unknownIds = new Set<string>()
  const apiNamespace = options.apiNamespace ?? 'browser'

  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression') return
    if (!isTCallExpression(node, callTargets)) return

    const args = (Array.isArray(node.arguments) ? node.arguments : []) as AstNode[]
    if (args.length === 0) return
    const firstArg = args[0]
    if (!firstArg) return
    const messageId = getStaticMessageId(firstArg)
    if (!messageId) return
    if (messageIds.size > 0 && !messageIds.has(messageId)) {
      unknownIds.add(messageId)
    }

    const callStart = node.start
    const callEnd = node.end
    if (typeof callStart !== 'number' || typeof callEnd !== 'number') return

    const serializedArgs = args
      .map((arg) => {
        if (typeof arg.start !== 'number' || typeof arg.end !== 'number') return ''
        return magic.slice(arg.start, arg.end)
      })
      .filter((arg) => arg.length > 0)
      .join(', ')

    magic.overwrite(callStart, callEnd, `${apiNamespace}.i18n.getMessage(${serializedArgs})`)
    count++
  })

  return {
    count,
    unknownIds: [...unknownIds].sort(),
    ...finishMagicStringTransform(code, magic, count, options),
  }
}

function hasI18nImport(code: string): boolean {
  return code.includes('vite-plugin-webext/i18n')
}

function collectImportedTCallTargets(ast: AstNode): {
  direct: Set<string>
  namespaces: Set<string>
} {
  const direct = new Set<string>()
  const namespaces = new Set<string>()

  walkAst(ast, (node) => {
    if (node.type !== 'ImportDeclaration') return
    const source = node.source as AstNode | undefined
    if (typeof source?.value !== 'string' || !I18N_IMPORT_SOURCES.has(source.value)) return

    const specifiers = Array.isArray(node.specifiers) ? (node.specifiers as AstNode[]) : []
    for (const specifier of specifiers) {
      if (specifier.type === 'ImportSpecifier') {
        const imported = specifier.imported as AstNode | undefined
        const local = specifier.local as AstNode | undefined
        if (imported?.name === 't' && typeof local?.name === 'string') {
          direct.add(local.name)
        }
      }
      if (specifier.type === 'ImportNamespaceSpecifier') {
        const local = specifier.local as AstNode | undefined
        if (typeof local?.name === 'string') {
          namespaces.add(local.name)
        }
      }
    }
  })

  return { direct, namespaces }
}

function isTCallExpression(
  node: AstNode,
  callTargets: { direct: Set<string>; namespaces: Set<string> },
): boolean {
  const callee = node.callee as AstNode | undefined
  if (!callee) return false

  if (callee.type === 'Identifier' && typeof callee.name === 'string') {
    return callTargets.direct.has(callee.name)
  }

  if ((callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') && !callee.computed) {
    const object = callee.object as AstNode | undefined
    const property = callee.property as AstNode | undefined
    return (
      object?.type === 'Identifier' &&
      typeof object.name === 'string' &&
      callTargets.namespaces.has(object.name) &&
      property?.type === 'Identifier' &&
      property.name === 't'
    )
  }

  return false
}

function getStaticMessageId(node: AstNode): string | null {
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value
  }
  if (node.type !== 'TemplateLiteral') return null

  const expressions = Array.isArray(node.expressions) ? node.expressions : []
  if (expressions.length !== 0) return null
  const quasis = Array.isArray(node.quasis) ? node.quasis : []
  const first = quasis[0] as { value?: { cooked?: unknown } } | undefined
  return typeof first?.value?.cooked === 'string' ? first.value.cooked : null
}

function renderLocaleMessageIdDts(messageIds: Set<string>): string {
  const lines = [...messageIds]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => `    ${JSON.stringify(id)}: true`)

  return (
    '// Auto-generated by vite-plugin-webext. Do not edit.\n' +
    'declare global {\n' +
    '  interface WebextI18nMessageIdMap {\n' +
    `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}` +
    '  }\n' +
    '}\n' +
    'export {}\n'
  )
}

function extractLocaleCodeFromFilePath(filePath: string): string {
  const basename = path.basename(filePath)
  const ext = path.extname(basename)
  const nameWithoutExt = basename.slice(0, -ext.length)
  return nameWithoutExt.replace(/-/g, '_')
}

async function readLocaleFiles(localeDir: string): Promise<string[]> {
  let entries: Array<{ name: string; isFile: () => boolean }>
  try {
    entries = (await fs.readdir(localeDir, {
      withFileTypes: true,
      encoding: 'utf8',
    })) as Array<{ name: string; isFile: () => boolean }>
  } catch (error) {
    const maybeError = error as NodeJS.ErrnoException
    if (maybeError.code === 'ENOENT') return []
    throw error
  }

  const results: string[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const extension = path.extname(entry.name)
    if (!LOCALE_SOURCE_EXTENSIONS.has(extension)) continue
    if (entry.name.endsWith('.d.ts')) continue
    const filePath = path.join(localeDir, entry.name)
    results.push(filePath)
  }

  return results.sort((a, b) => a.localeCompare(b))
}

export interface LocaleEntryData {
  locale: string
  messages: Record<string, unknown>
}

export function extractDefineLocaleMessageIds(source: string, filename = 'locale.ts'): Set<string> {
  return extractDefineLocaleMessageIdsFromProgram(parseLocaleProgram(source, filename), filename)
}

function extractDefineLocaleMessageIdsFromProgram(program: AstNode, filename: string): Set<string> {
  const ids = new Set<string>()
  for (const object of findDefineLocaleObjects(program, filename)) {
    for (const property of objectProperties(object, filename)) ids.add(property.key)
  }
  return ids
}

function extractDefineLocaleEntryFromProgram(
  program: AstNode,
  localeCode: string,
  filename: string,
): LocaleEntryData | null {
  const [object] = findDefineLocaleObjects(program, filename)
  if (!object) return null

  const messages: Record<string, unknown> = {}
  for (const property of objectProperties(object, filename)) {
    const value = literalValue(property.value, `${filename}:${property.key}`)
    if (typeof value !== 'string' && !isPlainObject(value)) {
      throw new Error(
        `[vite-plugin-webext] Locale message "${property.key}" in "${filename}" must be a string or an object.`,
      )
    }
    messages[property.key] = value
  }
  return { locale: localeCode, messages }
}

export function transformLocaleEntriesToMessagesJson(
  entries: LocaleEntryData[],
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {}
  for (const entry of entries) {
    const messages: Record<string, unknown> = {}
    for (const [id, value] of Object.entries(entry.messages)) {
      if (typeof value === 'string') {
        messages[id] = { message: value }
      } else if (value && typeof value === 'object') {
        messages[id] = value
      }
    }
    result[entry.locale] = messages
  }
  return result
}

function parseLocaleProgram(source: string, filename: string): AstNode {
  const parsed = parseSync(filename, source)
  if (parsed.errors.length > 0) {
    const details = parsed.errors
      .map((error) => typeof error.codeframe === 'string' ? error.codeframe : String(error.message))
      .join('\n')
    throw new Error(`[vite-plugin-webext] Could not parse locale file "${filename}":\n${details}`)
  }
  return parsed.program as unknown as AstNode
}

function findDefineLocaleObjects(program: AstNode, filename: string): AstNode[] {
  const objects: AstNode[] = []
  walkAst(program, (node) => {
    if (node.type !== 'CallExpression') return
    const callee = node.callee as AstNode | undefined
    if (!callee || !isDefineLocaleCallee(callee)) return
    const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : []
    const object = args[0] && unwrapExpression(args[0])
    if (object?.type !== 'ObjectExpression') {
      throw new Error(
        `[vite-plugin-webext] defineLocale() in "${filename}" must receive an object literal.`,
      )
    }
    objects.push(object)
  })
  return objects
}

function isDefineLocaleCallee(callee: AstNode): boolean {
  if (callee.type === 'Identifier') return callee.name === 'defineLocale'
  if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return false
  if (callee.computed) return false
  const property = callee.property as AstNode | undefined
  return property?.type === 'Identifier' && property.name === 'defineLocale'
}

interface LocaleObjectProperty {
  key: string
  value: AstNode
}

function objectProperties(object: AstNode, filename: string): LocaleObjectProperty[] {
  const properties = Array.isArray(object.properties) ? (object.properties as AstNode[]) : []
  const result: LocaleObjectProperty[] = []

  for (const property of properties) {
    if (property.type === 'SpreadElement') {
      throw new Error(`[vite-plugin-webext] Spread properties are not supported in defineLocale() (${filename}).`)
    }
    if (property.type !== 'Property' || property.kind !== 'init' || property.method) {
      throw new Error(`[vite-plugin-webext] defineLocale() only supports plain object properties (${filename}).`)
    }

    const key = staticPropertyKey(property, filename)
    const value = property.value as AstNode | undefined
    if (!value) {
      throw new Error(`[vite-plugin-webext] Missing value for locale message "${key}" (${filename}).`)
    }
    result.push({ key, value })
  }

  return result
}

function staticPropertyKey(property: AstNode, filename: string): string {
  const key = property.key as AstNode | undefined
  if (!key) throw new Error(`[vite-plugin-webext] Missing locale message key (${filename}).`)

  if (property.computed) {
    const unwrapped = unwrapExpression(key)
    if (unwrapped.type === 'Literal' && (typeof unwrapped.value === 'string' || typeof unwrapped.value === 'number')) {
      return String(unwrapped.value)
    }
    if (unwrapped.type === 'TemplateLiteral') return templateLiteralValue(unwrapped, filename)
    throw new Error(`[vite-plugin-webext] Locale message keys must be static strings (${filename}).`)
  }

  if (key.type === 'Identifier') return String(key.name)
  if (key.type === 'Literal' && (typeof key.value === 'string' || typeof key.value === 'number')) {
    return String(key.value)
  }
  throw new Error(`[vite-plugin-webext] Locale message keys must be static strings (${filename}).`)
}

function literalValue(node: AstNode, location: string): unknown {
  const value = unwrapExpression(node)

  switch (value.type) {
    case 'Literal': {
      const literal = value.value
      if (
        typeof literal === 'string' ||
        typeof literal === 'number' ||
        typeof literal === 'boolean' ||
        literal === null
      ) {
        return literal
      }
      break
    }
    case 'TemplateLiteral':
      return templateLiteralValue(value, location)
    case 'ObjectExpression': {
      const result: Record<string, unknown> = {}
      for (const property of objectProperties(value, location)) {
        result[property.key] = literalValue(property.value, `${location}.${property.key}`)
      }
      return result
    }
    case 'ArrayExpression': {
      const elements = Array.isArray(value.elements) ? (value.elements as Array<AstNode | null>) : []
      return elements.map((element, index) =>
        element ? literalValue(element, `${location}[${index}]`) : null,
      )
    }
    case 'UnaryExpression': {
      const operator = value.operator
      const argument = unwrapExpression(value.argument as AstNode)
      if ((operator === '-' || operator === '+') && argument.type === 'Literal' && typeof argument.value === 'number') {
        return operator === '-' ? -argument.value : argument.value
      }
      break
    }
  }

  throw new Error(
    `[vite-plugin-webext] ${location}: defineLocale() values must be static literals ` +
      '(strings, numbers, booleans, null, arrays, or objects).',
  )
}

function templateLiteralValue(node: AstNode, location: string): string {
  const expressions = Array.isArray(node.expressions) ? node.expressions : []
  if (expressions.length > 0) {
    throw new Error(`[vite-plugin-webext] ${location}: template literals must not contain expressions.`)
  }
  const quasis = Array.isArray(node.quasis) ? node.quasis : []
  const first = quasis[0] as { value?: { cooked?: unknown } } | undefined
  if (typeof first?.value?.cooked !== 'string') {
    throw new Error(`[vite-plugin-webext] ${location}: invalid template literal value.`)
  }
  return first.value.cooked
}

function unwrapExpression(node: AstNode): AstNode {
  let current = node
  while (
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'TSNonNullExpression' ||
    current.type === 'TSTypeAssertion' ||
    current.type === 'TSInstantiationExpression' ||
    current.type === 'ParenthesizedExpression'
  ) {
    const expression = current.expression as AstNode | undefined
    if (!expression || typeof expression !== 'object') break
    current = expression
  }
  return current
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
