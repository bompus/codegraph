/**
 * The names of an object literal's members, as the index lists them for a
 * search by name (upstream #3408). Written by the kernel
 * (codegraph-kernel/src/tsjs/data_members.rs), one row for each declaration
 * whose literal is longer than its signature shows:
 *
 *   names  `apiBaseUrl retries db { host pool { max } } #flags { beta }`
 *   lines  `12 1 1+9 1 1+2 1 7+2 1`
 *
 * `names` holds one token for each member, in source order. `{` and `}` enclose
 * the members of the literal the name before them holds. `#` marks a name that
 * has a `field` node. `lines` holds one entry for each name: how many lines it
 * starts after the name before it, and after `+` how many more it runs.
 */

export interface ListedMember {
  name: string;
  /** The members that hold it, outermost first. */
  path: string[];
  startLine: number; endLine: number;
  /** 3 when the words are the whole name, 2 when the name begins with them, 1 when it holds them. */
  match: 1 | 2 | 3;
  /** Whether it has a `field` node, which says more of it than the list does. */
  hasNode: boolean;
}

/** The id a listed member is shown under: its line, its path and the node whose list has it. No node is stored under it. */
export function listedMemberId(ownerId: string, member: Pick<ListedMember, 'name' | 'path' | 'startLine'>): string {
  return `field:listed:${member.startLine}:${[...member.path, member.name].join('.')}@${ownerId}`;
}

/** The id of the node whose list has the member `id` names; null for a stored node's id. */
export function listedMemberOwner(id: string): string | null {
  return id.startsWith('field:listed:') ? id.slice(id.indexOf('@') + 1) : null;
}

/** The words of a name or a search term, in small letters: `apiBaseUrl`, `api_base_url` and `api base url` are the same three. */
export function memberNameWords(term: string): string[] {
  return term.replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$1$2 ').toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/**
 * The members of one list whose names hold `words` in a row, the last as the
 * start of a word, closest first and then in source order; at most `limit`.
 * One pass over the list, which looks into the names that hold the longest word.
 */
export function findListedMembers(names: string, lines: string, words: readonly string[], limit: number, wanted: (member: ListedMember) => boolean = () => true): ListedMember[] {
  if (words.length === 0) return [];
  const longest = words.reduce((a, b) => (b.length > a.length ? b : a));
  const places = lines.split(' ');
  const path: string[] = [];
  const found: ListedMember[] = [];
  let [name, line, index] = ['', 0, 0];
  for (const token of names.split(' ')) {
    if (token === '{') path.push(name.replace('#', ''));
    else if (token === '}') path.pop();
    else {
      name = token;
      const [step, more = '0'] = (places[index++] ?? '').split('+');
      line += parseInt(step!, 10);
      if (!token.toLowerCase().includes(longest)) continue;
      const own = memberNameWords(token);
      const at = own.findIndex((_, i) => words.every((word, k) => (k < words.length - 1 ? own[i + k] === word : own[i + k]?.startsWith(word))));
      if (at < 0 || !Number.isFinite(line)) continue;
      const whole = at === 0 && own.length === words.length && own.at(-1) === words.at(-1);
      found.push({
        name: token.replace('#', ''), path: [...path], startLine: line, endLine: line + Number(more),
        match: whole ? 3 : at === 0 ? 2 : 1, hasNode: token.startsWith('#'),
      });
    }
  }
  return found.filter(wanted).sort((a, b) => b.match - a.match).slice(0, limit);
}
