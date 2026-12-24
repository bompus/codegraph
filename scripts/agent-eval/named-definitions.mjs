// The definitions a query names, read from the index, and which of them an
// explore answer shows. Neither asks a build, so two builds are judged alike.
import { existsSync } from 'node:fs';

// (Vite, under the tests, cannot resolve an import of node:sqlite.)
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|spec)\/|[._-](?:test|spec)\.\w+$/;

/** Whether `text` holds `path` whole: `a.ts` is in `(a.ts:2)`, not in `data.ts` or `src/a.ts`. */
function holdsPath(text, path) {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    if (!/[\w/.@-]$/.test(text.slice(0, at).replace(/(^|[^\w/.@-])\.\/$/, '$1')) && !/^(?:[\w/-]|\.\w)/.test(text.slice(at + path.length))) return true;
  }
  return false;
}

/** Whether a query names `file`: by its path, or by the end of it (`server.ts`, `mcp/server.ts`). */
export function namesFile(query, file) {
  const parts = file.split('/');
  return parts.some((_, i) => holdsPath(query, parts.slice(i).join('/')));
}

/** A path or a file name in a query. */
const PATHS = /[\w@.-]*\/[\w@./-]*|\b[\w-]+\.(?:[cm]?[jt]sx?|rs|json|md|sql|toml)\b/g;

/** The words of a query written as code: `getNodeById`, `match_by_exact_name`, `FTS_LIMIT`, `CodeGraph`, `col16`; never `timeout`. */
export function codeNames(query) {
  const words = query.replace(PATHS, ' ').match(/[A-Za-z_$][\w$]*/g) ?? [];
  return [...new Set(words.filter((w) => /[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|[A-Z]{2,}[a-z]|[A-Za-z]{2}\d/.test(w)))];
}

/** Members a query names with their owner, `Store.open`, as `{ owner, name }`. */
function ownedNames(query) {
  return [...query.replace(PATHS, ' ').matchAll(/([A-Za-z_$][\w$]*)(?:\.|::)(?=([A-Za-z_$][\w$]*))/g)].map(([, owner, name]) => ({ owner, name }));
}

/** Whether `owner` holds a definition: as its class, or as the module its path names. */
function isOwner(owner, { qualified, file, language, kind }) {
  const scope = qualified.split(/\.|::/).slice(0, -1);
  if (scope.includes(owner)) return true;
  const pathIsModule = scope.length === 0 || ['rust', 'python', 'go'].includes(language) || !['method', 'property', 'field', 'enum_member'].includes(kind);
  return pathIsModule && file.split('/').some((part) => part === owner || part.replace(/\.[^.]+$/, '') === owner);
}

/** Each definition of those names as `{ name, file, line }`; one in a test only when there is no other, one of another owner not when the query gives the owner. */
export function namedDefinitions(dbPath, queries) {
  // (Opening a missing file creates it.)
  if (!existsSync(dbPath)) throw new Error(`no index at ${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const find = db.prepare("SELECT DISTINCT name, qualified_name AS qualified, file_path AS file, start_line AS line, language, kind FROM nodes WHERE name = ? AND kind NOT IN ('import', 'export', 'file', 'parameter') AND language != 'markdown' ORDER BY file, line");
    return queries.map((query) => {
      const owned = ownedNames(query);
      const names = codeNames(query);
      return [...new Set([...names, ...owned.map((o) => o.name)])].flatMap((name) => {
        const all = find.all(name);
        const owners = owned.filter((o) => o.name === name).map((o) => o.owner);
        const inCode = (found) => {
          const code = found.filter((d) => !TEST_FILE.test(d.file));
          return code.length ? code : found;
        };
        const own = owners.flatMap((owner) => inCode(all.filter((d) => isOwner(owner, d))));
        const found = own.length || !names.includes(name) ? own : inCode(all);
        return [...new Map(found.map(({ file, line }) => [`${file}:${line}`, { name, file, line }])).values()];
      });
    });
  } finally {
    db.close();
  }
}

/** The definitions an answer places: the name and its line number on one line, under its file's header or beside its path. */
export function shownDefinitions(text, definitions) {
  const shown = new Set();
  let file = '';
  for (const line of text.split('\n')) {
    file = /^\*\*[^`\n]*`([^`]+)`\*\*/.exec(line)?.[1] ?? file;
    const words = new Set(line.match(/[\w$]+/g));
    for (const d of definitions) {
      if (words.has(d.name) && words.has(String(d.line)) && (file === d.file || holdsPath(line, d.file))) shown.add(d);
    }
  }
  return definitions.filter((d) => shown.has(d));
}
