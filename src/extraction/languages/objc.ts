import type { TreeNode as SyntaxNode } from '../parse-tree';
import { getChildByField, getNodeText } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import {
  blankLoneMacroLines,
  definingDeclaration,
  isConstDeclaration,
  OBJC_LONE_MACROS,
  rewriteFoundationEnumMacros,
  unnamedTypeVariableName,
} from './c-cpp';
import { rewriteRctExternShims } from './objc-rn-extern';

function findCompoundStatement(node: SyntaxNode): SyntaxNode | null {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child?.type === 'compound_statement') {
      return child;
    }
  }
  return null;
}

/** Build ObjC selector: `greet`, `doThing:`, or `doThing:with:`. */
function extractObjcMethodName(node: SyntaxNode, source: string): string | undefined {
  if (node.type !== 'method_definition' && node.type !== 'method_declaration') {
    return undefined;
  }

  const identifiers = node.namedChildren.filter((c) => c.type === 'identifier');
  if (identifiers.length === 0) return undefined;

  const hasParameters = node.namedChildren.some((c) => c.type === 'method_parameter');
  const firstIdentifier = identifiers[0];
  if (!firstIdentifier) return undefined;
  if (!hasParameters) {
    return getNodeText(firstIdentifier, source);
  }

  return identifiers.map((id) => `${getNodeText(id, source)}:`).join('');
}

/** Nullability / ARC qualifiers that sit where a return type's first type
 *  identifier does (`(nonnull instancetype)`, `(nullable Bar *)`) — never the type. */
const OBJC_TYPE_QUALIFIERS = new Set([
  'nonnull', 'nullable', 'null_unspecified', 'null_resettable',
  '_Nonnull', '_Nullable', '_Null_unspecified', '__nonnull', '__nullable',
  'const', 'volatile', 'strong', 'weak', 'copy', 'assign', 'retain', 'oneway',
  '__strong', '__weak', '__unsafe_unretained', '__autoreleasing', '__kindof',
]);

/** Collect the type identifiers under a `method_type`, in document order. */
function collectTypeIdentifiers(node: SyntaxNode, source: string, out: string[]): void {
  if (node.type === 'type_identifier') out.push(getNodeText(node, source).trim());
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child) collectTypeIdentifiers(child, source, out);
  }
}

/**
 * Capture an ObjC method's declared return type as a bare class name, for the
 * chained static-factory call mechanism (#750). `+ (Bar *)create` yields `Bar`;
 * a nullability/ARC qualifier (`(nonnull instancetype)`, `(nullable Bar *)`) is
 * skipped to reach the real type. `void` / `id` / `instancetype` / primitives
 * yield undefined — for a class-message factory that means the receiver's type
 * is the class itself (handled in resolution), so `[[X alloc] init]` and
 * singleton chains still resolve.
 */
function extractObjcReturnType(node: SyntaxNode, source: string): string | undefined {
  if (node.type !== 'method_definition' && node.type !== 'method_declaration') return undefined;
  const methodType = node.namedChildren.find((c) => c.type === 'method_type');
  if (!methodType) return undefined;
  const ids: string[] = [];
  collectTypeIdentifiers(methodType, source, ids);
  const name = ids.find((n) => !OBJC_TYPE_QUALIFIERS.has(n));
  if (!name || !/^[A-Za-z_]\w*$/.test(name) || name === 'void' || name === 'id' || name === 'instancetype') {
    return undefined;
  }
  return name;
}

function extractObjcPropertyName(node: SyntaxNode, source: string): string | null {
  if (node.type !== 'property_declaration') return null;

  const structDecl = node.namedChildren.find((c) => c.type === 'struct_declaration');
  if (!structDecl) return null;

  const structDeclarator = structDecl.namedChildren.find((c) => c.type === 'struct_declarator');
  if (!structDeclarator) return null;

  let current: SyntaxNode | null = structDeclarator;
  while (current) {
    const inner: SyntaxNode | undefined =
      getChildByField(current, 'declarator') ||
      current.namedChildren.find((c) => c.type === 'identifier' || c.type === 'pointer_declarator');
    if (!inner) break;
    if (inner.type === 'identifier') {
      return getNodeText(inner, source);
    }
    current = inner;
  }

  return null;
}

/**
 * Whether `node` is what the parser left of an Objective-C++ file's
 * `@implementation` it gave up on. C++ in one method's body can leave the
 * block, or the whole file, an ERROR node with the `@implementation` keyword,
 * the class's name and its method definitions as children, instead of a
 * `class_implementation`. Read as the implementation it is
 * ({@link visitBrokenImplementations}), its methods are the class's;
 * otherwise each was a function with no owner.
 */
function holdsBrokenImplementation(node: SyntaxNode, filePath: string): boolean {
  if (node.type !== 'ERROR' || !/\.mm$/i.test(filePath)) return false;
  return node.children.some((child) => child?.type === '@implementation');
}

/**
 * Walk an ERROR node that holds one or more `@implementation`s (see
 * {@link holdsBrokenImplementation}): each method and static function between
 * an `@implementation Name` and its `@end` is that class's, and everything else
 * recovery left there, most of it pieces of a torn method body, is walked as
 * it was, in the scope the ERROR node is in.
 */
function visitBrokenImplementations(node: SyntaxNode, ctx: ExtractorContext): void {
  const children = node.children.filter((child): child is SyntaxNode => child !== null);
  /** Walk `member` in the class when it is surely one of its own: a method, an `#if` around some, a static function. */
  const visitIn = (owner: string | null, member: SyntaxNode): void => {
    const own = owner !== null && member.startIndex < classEnd && (member.type === 'method_definition'
      || (member.type.startsWith('preproc_if') && /^[ \t]*[-+][ \t]*\(/m.test(getNodeText(member, ctx.source)))
      || (member.type === 'function_definition' && /^(?:template\s*<[^<>]*>\s*)?static\b/.test(getNodeText(member, ctx.source))));
    if (own) ctx.pushScope(owner);
    ctx.visitNode(member);
    if (own) ctx.popScope();
  };
  let classId: string | null = null;
  // The class's `@end` in the text: recovery can swallow it and run on.
  let classEnd = 0;
  for (let k = 0; k < children.length; k++) {
    const child = children[k]!;
    if (child.type === '@implementation') {
      classId = null;
      const name = children[k + 1];
      if (name?.type !== 'identifier') continue;
      k++;
      const atEnd = ctx.source.slice(child.startIndex).search(/^[ \t]*@end\b/m);
      classEnd = atEnd < 0 ? ctx.source.length : child.startIndex + atEnd;
      const className = getNodeText(name, ctx.source);
      // The class ends at its `@end`, or where the last definition before the next block does.
      let last = name;
      for (let j = k + 1; j < children.length; j++) {
        const type = children[j]!.type;
        if (type === '@implementation') break;
        if (type === 'implementation_definition' || type === '@end') last = children[j]!;
        if (type === '@end') break;
      }
      const classNode =
        ctx.nodes.find((n) => n.name === className && n.filePath === ctx.filePath && n.kind === 'class') ??
        ctx.createNode('class', className, child, { endLine: last.endPosition.row + 1, endColumn: last.endPosition.column });
      classId = classNode?.id ?? null;
    } else if (child.type === '@end') {
      classId = null;
    } else if (!child.isNamed) {
      continue;
    } else if (classId !== null && child.type === 'implementation_definition') {
      // Recovery can put the rest of the file, the next class with it, under one definition.
      for (const implChild of child.namedChildren) if (implChild) visitIn(classId, implChild);
    } else if (classId === null || child.type !== 'instance_variables') {
      visitIn(classId, child);
    }
  }
}

export const objcExtractor: LanguageExtractor = {
  // A macro alone on its line, like `NS_ASSUME_NONNULL_BEGIN` or
  // `RCT_EXTERN_C_BEGIN`, reads to the parser as the start of a declaration:
  // it swallowed the `typedef` below it, and an `@interface` below it lost
  // its class to error recovery. Blanked as in C, offsets kept. A
  // `typedef NS_ENUM(NSInteger, Name) {` is rewritten as `enum Name {`, and
  // React Native's shim for a Swift module, `@interface
  // RCT_EXTERN_MODULE(Name, Super)` and the macros under it, as the
  // implementation of `Name` it expands to (objc-rn-extern.ts).
  preParse: (source) =>
    blankLoneMacroLines(rewriteFoundationEnumMacros(rewriteRctExternShims(source)), OBJC_LONE_MACROS),
  functionTypes: ['function_definition'],
  // Only @interface emits a class node; @implementation reuses it via visitNode.
  classTypes: ['class_interface'],
  methodTypes: ['method_definition'],
  interfaceTypes: ['protocol_declaration'],
  interfaceKind: 'protocol',
  structTypes: ['struct_specifier'],
  // Objective-C is a C superset: union declarations preserve their own kind.
  unionTypes: ['union_specifier'],
  enumTypes: ['enum_specifier'],
  enumMemberTypes: ['enumerator'],
  typeAliasTypes: ['type_definition'],
  importTypes: ['preproc_include'],
  callTypes: ['call_expression', 'message_expression'],
  variableTypes: ['declaration'],
  propertyTypes: ['property_declaration'],
  nameField: 'declarator',
  bodyField: 'body',
  paramsField: 'parameters',
  getReturnType: extractObjcReturnType,
  // `static const NSInteger kMaxRetries = 3;` is a constant, as in C.
  isConst: isConstDeclaration,
  // A method is named by its selector. An unnamed struct, union or enum
  // defined in a declaration's type takes the first variable's name, as in C:
  // `static struct { … } placeholder;` is the struct `placeholder`.
  resolveName: (node, source) =>
    extractObjcMethodName(node, source) ?? unnamedTypeVariableName(node, source),
  // A struct, union or enum defined in a declaration's type is documented by
  // the comment above the declaration.
  getDeclarationWrapper: (node) => definingDeclaration(node) ?? undefined,
  extractPropertyName: extractObjcPropertyName,
  resolveBody: (node, bodyField) => {
    const fromField = getChildByField(node, bodyField);
    if (fromField) {
      return fromField;
    }
    return findCompoundStatement(node);
  },
  resolveTypeAliasKind: (node, _source) => {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (!child) continue;
      if (child.type === 'enum_specifier' && getChildByField(child, 'body')) return 'enum';
      if (child.type === 'struct_specifier' && getChildByField(child, 'body'))
        return 'struct';
      if (child.type === 'union_specifier' && getChildByField(child, 'body')) return 'union';
    }
    return undefined;
  },
  isStatic: (node) => /^\s*\+/.test(node.text),
  visitNode: (node, ctx: ExtractorContext) => {
    if (node.type !== 'class_implementation') {
      if (!holdsBrokenImplementation(node, ctx.filePath)) return false;
      visitBrokenImplementations(node, ctx);
      return true;
    }

    const classNameNode = node.namedChildren.find((c) => c.type === 'identifier');
    if (!classNameNode) return true;

    const className = getNodeText(classNameNode, ctx.source);
    const classNode =
      ctx.nodes.find(
        (n) => n.name === className && n.filePath === ctx.filePath && n.kind === 'class'
      ) ?? ctx.createNode('class', className, node, {});
    if (!classNode) return true;

    ctx.pushScope(classNode.id);
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child?.type === 'implementation_definition') {
        for (let j = 0; j < child.namedChildCount; j++) {
          const implChild = child.namedChild(j);
          if (implChild) ctx.visitNode(implChild);
        }
      }
    }
    ctx.popScope();
    return true;
  },
  extractImport: (node, source) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();
    const systemLib = node.namedChildren.find((c: SyntaxNode) => c.type === 'system_lib_string');
    if (systemLib) {
      return { moduleName: getNodeText(systemLib, source).replace(/^<|>$/g, ''), signature: importText };
    }
    const stringLiteral = node.namedChildren.find((c: SyntaxNode) => c.type === 'string_literal');
    if (stringLiteral) {
      const stringContent = stringLiteral.namedChildren.find((c: SyntaxNode) => c.type === 'string_content');
      if (stringContent) {
        return { moduleName: getNodeText(stringContent, source), signature: importText };
      }
    }
    return null;
  },
};
