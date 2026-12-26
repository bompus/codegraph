/**
 * C# Framework Resolver
 *
 * Handles ASP.NET Core, ASP.NET MVC, and common C# patterns.
 */

import { Node } from '../../types';
import { FrameworkResolver, UnresolvedRef, ResolvedRef, ResolutionContext } from '../types';
import { blankStringContents, stripCommentsForRegex } from '../strip-comments';
import { pickByNameAndKind } from './name-heuristic';
import { type AspnetDeclared, type AspnetInherit, aspnetAttributeRoutes, aspnetDeclaredTemplates, aspnetRoutePath } from './aspnet-routes';
import { lineAt } from '../synth-utils';

export const aspnetResolver: FrameworkResolver = {
  name: 'aspnet',
  languages: ['csharp'],
  // A Razor page's `@model CheckoutModel` names the PageModel in the
  // code-behind beside it (`Checkout.cshtml.cs`); these rules look there first.
  resolveLanguages: ['csharp', 'razor'],

  detect(context: ResolutionContext): boolean {
    // Check for .csproj files with ASP.NET references
    const allFiles = context.getAllFiles();
    for (const file of allFiles) {
      if (file.endsWith('.csproj')) {
        const content = context.readFile(file);
        if (content && (
          content.includes('Microsoft.AspNetCore') ||
          content.includes('Microsoft.NET.Sdk.Web') ||
          content.includes('System.Web.Mvc')
        )) {
          return true;
        }
      }
    }

    // Check for Program.cs with WebApplication
    const programCs = context.readFile('Program.cs');
    if (programCs && (
      programCs.includes('WebApplication') ||
      programCs.includes('CreateHostBuilder') ||
      programCs.includes('UseStartup')
    )) {
      return true;
    }

    // Check for Startup.cs (ASP.NET Core signature)
    if (context.fileExists('Startup.cs')) {
      return true;
    }

    // ASP.NET signatures in controller/entrypoint SOURCE — covers feature-folder
    // apps with no `/Controllers/` dir and a subdir `Program.cs` that the
    // root-only checks above miss (e.g. realworld: Features/*/FooController.cs).
    // `.csproj` often isn't in the indexed source set, so source-scan is the
    // reliable signal.
    // Endpoint-group apps (`Endpoints/TodoItems.cs : IEndpointGroup`) have
    // none of those names: their files, and the extension that maps them, count.
    for (const file of allFiles) {
      if (!/(?:Controller|Program|Startup|Endpoints?|Extensions)\.cs$/.test(file) && !/(?:^|\/)Endpoints\/[^/]+\.cs$/.test(file)) continue;
      const c = context.readFile(file);
      if (c && (
        /\[(?:ApiController|Route|Http(?:Get|Post|Put|Patch|Delete))\b/.test(c) ||
        c.includes('ControllerBase') || c.includes(': Controller') ||
        c.includes('MapControllers') || c.includes('WebApplication') ||
        c.includes('Microsoft.AspNetCore') || c.includes('IEndpointGroup') ||
        c.includes('EndpointGroupBase') || c.includes('RouteGroupBuilder')
      )) return true;
    }
    return false;
  },

  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
    // Pattern 1: Controller references
    if (ref.referenceName.endsWith('Controller')) {
      const result = resolveByNameAndKind(ref, CLASS_KINDS, CONTROLLER_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.85,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 2: Service references (dependency injection)
    if (ref.referenceName.endsWith('Service') || ref.referenceName.startsWith('I') && ref.referenceName.length > 1) {
      const result = resolveByNameAndKind(ref, SERVICE_KINDS, SERVICE_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.85,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 3: Repository references
    if (ref.referenceName.endsWith('Repository')) {
      const result = resolveByNameAndKind(ref, SERVICE_KINDS, REPO_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.85,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 4: Model/Entity references
    if (/^[A-Z][a-zA-Z]+$/.test(ref.referenceName)) {
      const result = resolveByNameAndKind(ref, CLASS_KINDS, MODEL_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.7,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 5: ViewModel references
    if (ref.referenceName.endsWith('ViewModel') || ref.referenceName.endsWith('Dto')) {
      const result = resolveByNameAndKind(ref, CLASS_KINDS, VIEWMODEL_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.8,
          resolvedBy: 'framework',
        };
      }
    }

    return null;
  },

  extract(filePath, content) {
    if (!filePath.endsWith('.cs')) return { nodes: [], references: [] };
    const nodes: Node[] = [];
    const references: UnresolvedRef[] = [];
    const now = Date.now();
    const safe = stripCommentsForRegex(content, 'csharp');

    // Attribute routing: each controller's own `[Route]` templates (or its
    // base class's), each action's verb, `[AcceptVerbs]` and `[Route]`
    // attributes, and the route tokens, as ASP.NET Core reads them (#2905).
    const seen = new Set<string>();
    for (const r of aspnetAttributeRoutes(safe)) {
      const id = `route:${filePath}:${r.line}:${r.method}:${r.path}`;
      if (seen.has(id)) continue;
      seen.add(id);
      nodes.push({
        id,
        kind: 'route',
        name: `${r.method} ${r.path}`,
        // A controller that declares no template takes its base class's, which
        // postExtract reads once every file is in: the qualified name keeps
        // what the route is made of until then (inheritedControllerRoutes).
        qualifiedName: r.inherit
          ? `${filePath}::aspnet-base:${JSON.stringify({ ...r.inherit, method: r.method })}`
          : `${filePath}::route:${r.path}`,
        filePath,
        startLine: r.line,
        endLine: r.line,
        startColumn: 0,
        endColumn: r.length,
        language: 'csharp',
        updatedAt: now,
      });
      references.push({
        fromNodeId: id,
        referenceName: r.handler,
        referenceKind: 'references',
        line: r.line,
        column: 0,
        filePath,
        language: 'csharp',
      });
    }

    let match: RegExpExecArray | null;

    // Minimal APIs: app.MapGet("/path", handler)
    const minimalRegex = /\.Map(Get|Post|Put|Patch|Delete)\s*\(\s*"([^"]+)"\s*,\s*([^,)]+)/g;
    while ((match = minimalRegex.exec(safe)) !== null) {
      const [, verb, rawPath, handlerExpr] = match;
      // `app.MapGet("api/todos", …)` serves `/api/todos`.
      const routePath = joinCsPath('', rawPath!);
      const method = verb!.toUpperCase();
      const line = lineAt(safe, match.index);

      const routeNode: Node = {
        id: `route:${filePath}:${line}:${method}:${routePath}`,
        kind: 'route',
        name: `${method} ${routePath}`,
        qualifiedName: `${filePath}::route:${routePath}`,
        filePath,
        startLine: line,
        endLine: line,
        startColumn: 0,
        endColumn: match[0].length,
        language: 'csharp',
        updatedAt: now,
      };
      nodes.push(routeNode);

      const handlerName = extractCSharpTailIdent(handlerExpr!);
      if (handlerName) {
        references.push({
          fromNodeId: routeNode.id,
          referenceName: handlerName,
          referenceKind: 'references',
          line,
          column: 0,
          filePath,
          language: 'csharp',
        });
      }
    }

    // Minimal APIs, handler first — the endpoint-group idiom (Jason Taylor's
    // Clean Architecture template and its descendants):
    //
    //   public class TodoItems : IEndpointGroup {
    //     public static void Map(RouteGroupBuilder group) {
    //       group.MapPost(CreateTodoItem);
    //       group.MapPut(UpdateTodoItem, "{id}");
    //
    // The class is the group, the handler is the first argument, the path the
    // optional second. The group's prefix is the app's convention
    // (`$"/api/{groupName}"`, read repo-wide in postExtract) or the class's own
    // `RoutePrefix` literal; here the route is named under the class.
    const groupRegex = /\.Map(Get|Post|Put|Patch|Delete)\s*\(\s*([A-Za-z_]\w*)\s*(?:,\s*"([^"]*)")?\s*\)/g;
    const routePrefixLiteral = /\bRoutePrefix\s*(?:=>|=)\s*"([^"]+)"/.exec(safe);
    let classes: RegExpMatchArray[] | undefined;
    let classesAbove = 0;
    while ((match = groupRegex.exec(safe)) !== null) {
      const [, verb, handlerName, sub] = match;
      const method = verb!.toUpperCase();
      const line = lineAt(safe, match.index);
      // (The matches come in order, and so do the classes above them.)
      classes ??= [...safe.matchAll(/\bclass\s+([A-Za-z_]\w*)/g)];
      while (classesAbove < classes.length && classes[classesAbove]!.index! + classes[classesAbove]![0].length <= match.index) classesAbove++;
      const classMatch = classes[classesAbove - 1];
      if (!classMatch) continue;
      const group = classMatch[1]!;
      const routePath = joinCsPath(routePrefixLiteral ? routePrefixLiteral[1]! : `/${group}`, sub ?? '');
      const routeNode: Node = {
        id: `route:${filePath}:${line}:${method}:${routePath}`,
        kind: 'route',
        name: `${method} ${routePath}`,
        qualifiedName: `${filePath}::group:${group}:${method}:${sub ?? ''}`,
        filePath,
        startLine: line,
        endLine: line,
        startColumn: 0,
        endColumn: match[0].length,
        language: 'csharp',
        updatedAt: now,
      };
      nodes.push(routeNode);
      references.push({
        fromNodeId: routeNode.id,
        referenceName: handlerName!,
        referenceKind: 'references',
        line,
        column: 0,
        filePath,
        language: 'csharp',
      });
    }

    // FastEndpoints: an endpoint class (`: Endpoint<TReq, TRes>`,
    // `EndpointWithoutRequest`, `Ep.Req<…>.Res<…>`) declares its verb and path in
    // `Configure()` — `Get("/Contributors")`, `Post(CreateContributorRequest.Route)`
    // — and handles the request in its own `HandleAsync` / `ExecuteAsync`. A
    // constant path (`X.Route`, usually in the request's own file) is read in
    // postExtract; until then the route is named by the expression.
    const structural = blankStringContents(safe);
    const endpointClass = /\bclass\s+([A-Za-z_]\w*)[^{;]*?:\s*(?:FastEndpoints\.)?(?:Endpoint(?:WithoutRequest|WithoutResponse)?\b|Ep\.)/g;
    while ((match = endpointClass.exec(safe)) !== null) {
      const open = safe.indexOf('{', match.index + match[0].length);
      const end = closingBrace(structural, open);
      if (open < 0 || end < 0) continue;
      const body = safe.slice(open + 1, end);
      const configure = /\bvoid\s+Configure\s*\(\s*\)\s*\{/.exec(body);
      if (!configure) continue;
      const handler = /\b(HandleAsync|ExecuteAsync)\s*\(/.exec(body)?.[1];
      const verbRegex = /\b(Get|Post|Put|Patch|Delete)\s*\(\s*([^;]*?)\s*\)\s*;/g;
      const configureOpen = open + 1 + configure.index + configure[0].length - 1;
      const configureEnd = closingBrace(structural, configureOpen);
      if (configureEnd < 0) continue;
      const configureBody = safe.slice(configureOpen + 1, configureEnd);
      let verb: RegExpExecArray | null;
      while ((verb = verbRegex.exec(configureBody)) !== null) {
        const method = verb[1]!.toUpperCase();
        const args = verb[2]!;
        // `$"/{nameof(Project)}s"` is `/Projects`.
        const literals = [...args.matchAll(/"([^"]+)"/g)].map((l) => joinCsPath('', l[1]!.replace(/\{\s*nameof\s*\(\s*(\w+)\s*\)\s*\}/g, '$1')));
        const constant = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(args);
        const targets = literals.length > 0 ? literals.map((p) => ({ name: p, key: p })) : constant ? [{ name: `${constant[1]}.${constant[2]}`, key: `const:${constant[1]}.${constant[2]}` }] : [];
        const line = lineAt(safe, configureOpen + 1 + verb.index);
        for (const t of targets) {
          const id = `route:${filePath}:${line}:${method}:${t.name}`;
          nodes.push({
            id, kind: 'route', name: `${method} ${t.name}`,
            qualifiedName: `${filePath}::fastendpoint:${method}:${t.key}`,
            filePath, startLine: line, endLine: line, startColumn: 0, endColumn: 0, language: 'csharp', updatedAt: now,
          });
          if (handler) references.push({ fromNodeId: id, referenceName: handler, referenceKind: 'references', line, column: 0, filePath, language: 'csharp' });
        }
      }
    }

    return { nodes, references };
  },

  /** Route names only the whole repository can give: FastEndpoints constant paths, endpoint-group prefixes, inherited controller templates. */
  postExtract(context: ResolutionContext): Node[] {
    return [...fastEndpointConstantRoutes(context), ...endpointGroupRoutes(context), ...inheritedControllerRoutes(context)];
  },
};

/** The mark of a route whose controller declares no `[Route]` of its own: what it is made of, as JSON. */
const INHERITED_ROUTE = '::aspnet-base:';

/**
 * A controller with no `[Route]` of its own takes the templates of the
 * nearest base class that declares any — jellyfin's controllers derive from
 * `BaseJellyfinApiController`, whose `[Route("[controller]")]` names
 * `/Audio/{itemId}/stream` — wherever that base is declared, and its area the
 * same way. Only the first such template names the route; with none, the
 * route is the action's alone. Idempotent: the qualified name keeps what the
 * route is made of.
 */
function inheritedControllerRoutes(context: ResolutionContext): Node[] {
  const updates: Node[] = [];
  const declarations = inheritedDeclarations(context);
  const bases = new Map<string, InheritedBase>();
  for (const route of context.getNodesByKind('route')) {
    if (route.language !== 'csharp') continue;
    const at = route.qualifiedName.indexOf(INHERITED_ROUTE);
    if (at < 0) continue;
    let made: AspnetInherit & { method: string };
    try {
      made = JSON.parse(route.qualifiedName.slice(at + INHERITED_ROUTE.length)) as typeof made;
    } catch {
      continue;
    }
    const base = bases.get(made.base) ?? inheritedBase(made.base, declarations);
    bases.set(made.base, base);
    const name = `${made.method} ${aspnetRoutePath(made.prefix ?? base.template ?? null, made.template, made.controller, made.action, (made.area === null ? base.area : made.area) ?? null)}`;
    if (name !== route.name) updates.push({ ...route, name });
  }
  return updates;
}

interface InheritedBase {
  template: AspnetDeclared;
  area: AspnetDeclared;
}

interface InheritedDeclaration extends InheritedBase {
  next: string | null;
}

/**
 * The first `[Route]` template and the first `[Area]` the C# class `name`
 * passes to its subclasses: its own, or its nearest base's. Each class is read
 * once in a walk, since names that repeat can lead back to it, and a walk is
 * kept only for the class it starts from, so no controller's route depends on
 * which was read before it.
 */
function inheritedBase(name: string, declarations: (name: string) => InheritedDeclaration[]): InheritedBase {
  const found: InheritedBase = { template: null, area: null };
  const seen = new Set([name]);
  // Level by level: every half of a partial class before the bases they name.
  const ahead = [...declarations(name)];
  for (let i = 0; i < ahead.length && (found.template === null || found.area === null); i++) {
    const { template, area, next } = ahead[i]!;
    if (found.template === null) found.template = template;
    if (found.area === null) found.area = area;
    if (next === null || seen.has(next)) continue;
    seen.add(next);
    ahead.push(...declarations(next));
  }
  return found;
}

/** What each declaration of a C# class passes to its subclasses, read once per class; `next` is its base in another file. */
function inheritedDeclarations(context: ResolutionContext): (name: string) => InheritedDeclaration[] {
  const read = new Map<string, InheritedDeclaration[]>();
  return (name) => {
    let declared = read.get(name);
    if (!declared) {
      declared = context.getNodesByName(name).flatMap((decl) => {
        const content = decl.language === 'csharp' && decl.kind === 'class' ? context.readFile(decl.filePath) : null;
        const passed = content ? aspnetDeclaredTemplates(stripCommentsForRegex(content, 'csharp'), name) : null;
        return passed ? [passed] : [];
      });
      read.set(name, declared);
    }
    return declared;
  };
}

/**
 * A FastEndpoints route named by a constant (`Post(CreateContributorRequest.Route)`)
 * gets the constant's value: `public const string Route = "/Contributors";` in
 * that class, wherever it is declared. Idempotent — the qualified name keeps the
 * expression.
 */
function fastEndpointConstantRoutes(context: ResolutionContext): Node[] {
  const updates: Node[] = [];
  for (const route of context.getNodesByKind('route')) {
    if (route.language !== 'csharp') continue;
    const q = /::fastendpoint:([A-Z]+):const:([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(route.qualifiedName);
    if (!q) continue;
    const [, method, owner, field] = q;
    let value: string | null = null;
    for (const decl of context.getNodesByName(owner!)) {
      if (decl.language !== 'csharp' || (decl.kind !== 'class' && decl.kind !== 'struct')) continue;
      const text = context.readFile(decl.filePath) ?? '';
      const m = new RegExp(`\\b(?:const\\s+string|static\\s+readonly\\s+string|static\\s+string)\\s+${field}\\s*=\\s*"([^"]+)"`).exec(text);
      if (m) {
        value = m[1]!;
        break;
      }
    }
    if (!value) continue;
    const name = `${method} ${joinCsPath('', value)}`;
    if (name !== route.name) updates.push({ ...route, name });
  }
  return updates;
}

/**
 * The endpoint-group prefix convention, read once from the app: the
 * `MapGroup($"/api/{groupName}")` that registers every `IEndpointGroup`
 * (or `EndpointGroupBase`) under a head — `/api/` — before the class name.
 * A group route extracted as `POST /TodoItems` becomes `POST /api/TodoItems`;
 * a class with its own `RoutePrefix` literal already has its path. Idempotent:
 * `qualifiedName` keeps the group and the sub-path.
 */
function endpointGroupRoutes(context: ResolutionContext): Node[] {
  let head: string | null = null;
  let looked = 0;
  for (const file of context.getAllFiles()) {
    if (!file.endsWith('.cs')) continue;
    const content = context.readFile(file);
    if (!content || !content.includes('MapGroup')) continue;
    if (++looked > 400) break;
    const m = /\$"([^"{]*)\{\s*(?:groupName|type\.Name|name|prefix)\s*\}"/.exec(content) ?? /MapGroup\(\s*\$"([^"{]*)\{/.exec(content);
    if (m) {
      head = m[1]!;
      break;
    }
  }
  if (!head || head === '/' || head === '') return [];
  const updates: Node[] = [];
  for (const route of context.getNodesByKind('route')) {
    if (route.language !== 'csharp') continue;
    const q = /::group:([A-Za-z_]\w*):([A-Z]+):(.*)$/.exec(route.qualifiedName);
    if (!q) continue;
    const content = context.readFile(route.filePath);
    if (content && /\bRoutePrefix\s*(?:=>|=)\s*"/.test(content)) continue;
    const name = `${q[2]} ${joinCsPath(head.replace(/\/+$/, '') + '/' + q[1], q[3]!)}`;
    if (name !== route.name) updates.push({ ...route, name });
  }
  return updates;
}

/** Join a class-level [Route] prefix and an action's path into one normalized `/path`. */
function joinCsPath(prefix: string, sub: string): string {
  const parts = [prefix, sub].map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  return '/' + parts.join('/');
}

/** Extract last identifier from an expression like `MyService.Handler` or `Handler`. */
function extractCSharpTailIdent(expr: string): string | null {
  const cleaned = expr.trim().replace(/\s+/g, '');
  const m = cleaned.match(/(?:\.|^)([A-Za-z_][A-Za-z0-9_]*)$/);
  return m ? m[1]! : null;
}

// Directory patterns
const CONTROLLER_DIRS = ['/Controllers/'];
const SERVICE_DIRS = ['/Services/', '/Service/', '/Application/'];
const REPO_DIRS = ['/Repositories/', '/Repository/', '/Data/', '/Infrastructure/'];
const MODEL_DIRS = ['/Models/', '/Model/', '/Entities/', '/Entity/', '/Domain/'];
const VIEWMODEL_DIRS = ['/ViewModels/', '/ViewModel/', '/DTOs/', '/Dto/'];

const CLASS_KINDS = new Set(['class']);
const SERVICE_KINDS = new Set(['class', 'interface']);

/** A framework name heuristic's pick (see name-heuristic.ts), preferring these folders. */
function resolveByNameAndKind(
  ref: UnresolvedRef,
  kinds: Set<string>,
  preferredDirPatterns: string[],
  context: ResolutionContext,
): string | null {
  return pickByNameAndKind(ref, kinds, (f) => preferredDirPatterns.some((d) => f.includes(d)), context);
}

/** Match braces in comment-stripped text with string contents blanked. */
function closingBrace(text: string, open: number): number {
  if (open < 0 || text[open] !== '{') return -1;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i;
  }
  return -1;
}
