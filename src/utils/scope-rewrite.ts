import type { MagicStringLike } from '../magic-string.ts'
import type { AstNode } from './ast.ts'

interface Scope {
  parent: Scope | null
  declared: Set<string>
}

export interface GlobalIdentifierReference {
  node: AstNode
  parent: AstNode
  key: string
  /** True for `{ browser }`, where the property key must be preserved. */
  shorthand: boolean
}

const SKIPPED_KEYS = new Set([
  'parent',
  'loc',
  'range',
  'start',
  'end',
  'comments',
  'errors',
  'tokens',
])

const TS_VALUE_WRAPPERS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
  'TSExportAssignment',
])

/** Rewrite references to global identifiers, leaving locally declared names alone. */
export function rewriteGlobalIdentifiers(
  ast: AstNode,
  sources: ReadonlySet<string>,
  target: string,
  magic: MagicStringLike,
): number {
  let count = 0
  walkGlobalIdentifierReferences(ast, sources, ({ node, shorthand }) => {
    if (typeof node.start !== 'number' || typeof node.end !== 'number') return
    magic.overwrite(node.start, node.end, shorthand ? `${node.name}: ${target}` : target)
    count++
  })
  return count
}

/** Walk value references that resolve to the global object, skipping shadowed names. */
export function walkGlobalIdentifierReferences(
  ast: AstNode,
  names: ReadonlySet<string>,
  visit: (reference: GlobalIdentifierReference) => void,
): void {
  const scopes = new WeakMap<object, Scope>()
  const bindings = new WeakSet<object>()
  const root: Scope = { parent: null, declared: new Set() }
  collectScopes(ast, root, root, names, scopes, bindings)
  visitReferences(ast, undefined, undefined, scopes, bindings, names, visit)
}

function collectScopes(
  node: AstNode,
  scope: Scope,
  varScope: Scope,
  names: ReadonlySet<string>,
  scopes: WeakMap<object, Scope>,
  bindings: WeakSet<object>,
) {
  scopes.set(node, scope)
  let childScope = scope
  let childVarScope = varScope

  switch (node.type) {
    case 'FunctionDeclaration': {
      declareIdentifier(asNode(node.id), scope, names, bindings)
      childScope = createScope(scope)
      childVarScope = childScope
      for (const parameter of asArray(node.params)) {
        markPattern(parameter, childScope, names, bindings)
      }
      break
    }
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      childScope = createScope(scope)
      childVarScope = childScope
      if (node.type === 'FunctionExpression') {
        declareIdentifier(asNode(node.id), childScope, names, bindings)
      }
      for (const parameter of asArray(node.params)) {
        markPattern(parameter, childScope, names, bindings)
      }
      break
    }
    case 'ClassDeclaration': {
      declareIdentifier(asNode(node.id), scope, names, bindings)
      childScope = createScope(scope)
      declareIdentifier(asNode(node.id), childScope, names, bindings)
      break
    }
    case 'ClassExpression': {
      childScope = createScope(scope)
      declareIdentifier(asNode(node.id), childScope, names, bindings)
      break
    }
    case 'StaticBlock': {
      childScope = createScope(scope)
      childVarScope = childScope
      break
    }
    case 'BlockStatement':
    case 'SwitchStatement':
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WithStatement':
    case 'TSModuleDeclaration': {
      childScope = createScope(scope)
      break
    }
    case 'CatchClause': {
      childScope = createScope(scope)
      markPattern(asNode(node.param), childScope, names, bindings)
      break
    }
    case 'VariableDeclaration': {
      const target = node.kind === 'var' ? varScope : scope
      for (const declaration of asArray(node.declarations)) {
        markPattern(asNode(declaration.id), target, names, bindings)
      }
      break
    }
    case 'ImportDeclaration': {
      for (const specifier of asArray(node.specifiers)) {
        const local = asNode(specifier.local)
        if (local?.type === 'Identifier' && typeof local.name === 'string' && names.has(local.name)) {
          bindings.add(local)
          scope.declared.add(local.name)
        }
      }
      break
    }
    case 'TSEnumDeclaration':
    case 'TSImportEqualsDeclaration': {
      declareIdentifier(asNode(node.id), scope, names, bindings)
      break
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(key)) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) collectScopes(item, childScope, childVarScope, names, scopes, bindings)
      }
      continue
    }
    if (isNode(value)) collectScopes(value, childScope, childVarScope, names, scopes, bindings)
  }
}

function visitReferences(
  node: AstNode,
  parent: AstNode | undefined,
  key: string | undefined,
  scopes: WeakMap<object, Scope>,
  bindings: WeakSet<object>,
  names: ReadonlySet<string>,
  visit: (reference: GlobalIdentifierReference) => void,
) {
  if (node.type.startsWith('TS') && !TS_VALUE_WRAPPERS.has(node.type)) return

  if (node.type === 'Property' && node.shorthand && !node.computed) {
    const propertyKey = asNode(node.key)
    if (
      propertyKey?.type === 'Identifier' &&
      typeof propertyKey.name === 'string' &&
      names.has(propertyKey.name) &&
      !bindings.has(node) &&
      isGlobalReference(propertyKey, scopes, names)
    ) {
      visit({ node: propertyKey, parent: node, key: 'key', shorthand: true })
      return
    }
  }

  if (node.type === 'Identifier') {
    if (
      typeof node.name === 'string' &&
      names.has(node.name) &&
      !bindings.has(node) &&
      parent &&
      key !== undefined &&
      isReferencePosition(parent, key) &&
      isGlobalReference(node, scopes, names)
    ) {
      visit({ node, parent, key, shorthand: false })
    }
    return
  }

  for (const [childKey, value] of Object.entries(node)) {
    if (SKIPPED_KEYS.has(childKey)) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) visitReferences(item, node, childKey, scopes, bindings, names, visit)
      }
      continue
    }
    if (isNode(value)) visitReferences(value, node, childKey, scopes, bindings, names, visit)
  }
}

function isReferencePosition(parent: AstNode, key: string): boolean {
  switch (parent.type) {
    case 'MemberExpression':
    case 'OptionalMemberExpression':
      return key !== 'property' || parent.computed === true
    case 'MethodDefinition':
    case 'PropertyDefinition':
    case 'AccessorProperty':
      return key !== 'key' || parent.computed === true
    case 'Property':
      return key !== 'key' || parent.computed === true
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
    case 'ExportSpecifier':
      return false
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      return key !== 'label'
    case 'MetaProperty':
      return false
    case 'VariableDeclarator':
      return key !== 'id'
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return key !== 'id' && key !== 'params'
    case 'ClassDeclaration':
    case 'ClassExpression':
      return key !== 'id'
    case 'CatchClause':
      return key !== 'param'
    case 'RestElement':
      return key !== 'argument'
    case 'ArrayPattern':
    case 'ObjectPattern':
    case 'TSParameterProperty':
      return false
    case 'AssignmentPattern':
      return key !== 'left'
    default:
      return true
  }
}

function isGlobalReference(
  node: AstNode,
  scopes: WeakMap<object, Scope>,
  names: ReadonlySet<string>,
): boolean {
  if (typeof node.name !== 'string' || !names.has(node.name)) return false
  let scope = scopes.get(node)
  while (scope) {
    if (scope.declared.has(node.name)) return false
    scope = scope.parent ?? undefined
  }
  return true
}

function createScope(parent: Scope): Scope {
  return { parent, declared: new Set() }
}

function declareIdentifier(
  node: AstNode | undefined,
  scope: Scope,
  names: ReadonlySet<string>,
  bindings: WeakSet<object>,
) {
  if (node?.type !== 'Identifier' || typeof node.name !== 'string' || !names.has(node.name)) return
  bindings.add(node)
  scope.declared.add(node.name)
}

function markPattern(
  node: AstNode | undefined,
  scope: Scope,
  names: ReadonlySet<string>,
  bindings: WeakSet<object>,
) {
  if (!node) return

  switch (node.type) {
    case 'Identifier':
      declareIdentifier(node, scope, names, bindings)
      break
    case 'RestElement':
      markPattern(asNode(node.argument), scope, names, bindings)
      break
    case 'AssignmentPattern':
      markPattern(asNode(node.left), scope, names, bindings)
      break
    case 'ArrayPattern':
      for (const element of asArray(node.elements)) markPattern(element, scope, names, bindings)
      break
    case 'ObjectPattern':
      for (const property of asArray(node.properties)) {
        if (property.type === 'RestElement') {
          markPattern(asNode(property.argument), scope, names, bindings)
          continue
        }
        if (property.type !== 'Property') continue
        bindings.add(property)
        markPattern(asNode(property.value), scope, names, bindings)
      }
      break
    case 'TSParameterProperty':
      markPattern(asNode(node.parameter), scope, names, bindings)
      break
    case 'Property':
      markPattern(asNode(node.value), scope, names, bindings)
      break
  }
}

function asArray(value: unknown): AstNode[] {
  return Array.isArray(value) ? (value as AstNode[]) : []
}

function asNode(value: unknown): AstNode | undefined {
  return isNode(value) ? value : undefined
}

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as AstNode).type === 'string'
}

