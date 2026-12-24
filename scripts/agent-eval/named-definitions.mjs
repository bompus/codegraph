// The definitions a query names, read from the index, and which of them an
// explore answer shows. Neither asks a build, so two builds are judged alike.

// (Vite, under the tests, cannot resolve an import of node:sqlite.)
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

/** Past this many definitions a name says too little to expect them all. */
const MAX_DEFINITIONS = 5;

/** The words of a query written as code: `getNodeById`, `match_by_exact_name`, `FTS_LIMIT`, `CodeGraph`; never `timeout`. */
export function codeNames(query) {
  const words = query.replace(/[\w@.-]*\/[\w@./-]*|\b[\w-]+\.(?:[cm]?[jt]sx?|rs|json|md|sql|toml)\b/g, ' ').match(/[A-Za-z_$][\w$]*/g) ?? [];
  return [...new Set(words.filter((w) => /[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|[A-Z]{2,}[a-z]/.test(w)))];
}

/** Each definition of those names as `{ name, file, line }`. */
export function namedDefinitions(dbPath, queries) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const find = db.prepare("SELECT DISTINCT name, file_path AS file, start_line AS line FROM nodes WHERE name = ? AND kind NOT IN ('import', 'export', 'file', 'parameter') ORDER BY file, line");
    return queries.map((query) => codeNames(query).flatMap((name) => {
      const found = find.all(name);
      return found.length > MAX_DEFINITIONS ? [] : found;
    }));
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
      if (words.has(d.name) && words.has(String(d.line)) && (file === d.file || line.includes(d.file))) shown.add(d);
    }
  }
  return definitions.filter((d) => shown.has(d));
}
