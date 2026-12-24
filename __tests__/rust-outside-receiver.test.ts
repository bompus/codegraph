/**
 * A Rust method call on a value of an outside crate's type, or on what that
 * value's own methods return, can't mean a same-named inherent method of a
 * project type (#3483): `resp.status().is_success()` on a
 * `reqwest::blocking::Response` is `StatusCode::is_success`, not the
 * project's `LocalResp::is_success`. A sibling crate stands in for reqwest,
 * and only `app` is indexed, so `ext` stays outside the project. Calls whose
 * receiver can be the project's type keep their edges.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

const EXT = `pub mod blocking {
    pub struct Response { code: u16 }
    impl Response {
        pub fn status(&self) -> super::StatusCode { super::StatusCode(self.code) }
    }
}
pub struct StatusCode(pub u16);
impl StatusCode {
    pub fn is_success(&self) -> bool { self.0 < 300 }
}
pub struct Holder<T>(pub T);
impl<T> Holder<T> {
    pub fn get(&self) -> &T { &self.0 }
}
`;

const APP = `use ext::blocking::Response;

pub struct LocalResp;

impl LocalResp {
    pub fn is_success(&self) -> bool {
        true
    }
}

pub trait Wrap {
    fn local(&self) -> LocalResp;
}

impl Wrap for Response {
    fn local(&self) -> LocalResp {
        LocalResp
    }
}

fn check(resp: ext::blocking::Response) -> bool {
    resp.status().is_success()
}

fn check_ref(resp: &Response) -> bool {
    resp.status().is_success()
}

fn check_typed_local(code: u16) -> bool {
    let resp: ext::blocking::Response = make(code);
    let status: ext::StatusCode = resp.status();
    status.is_success()
}

fn make(_code: u16) -> Response {
    unimplemented!()
}

fn local_check(resp: &LocalResp) -> bool {
    resp.is_success()
}

fn wrapped(resp: &Response) -> bool {
    resp.local().is_success()
}

fn optional(o: Option<LocalResp>) -> bool {
    o.unwrap().is_success()
}

pub struct Parsed;

impl Parsed {
    pub fn parsed_ok(&self) -> bool {
        true
    }
}

impl std::str::FromStr for Parsed {
    type Err = ();
    fn from_str(_s: &str) -> Result<Self, ()> {
        Ok(Parsed)
    }
}

fn take(_p: &Parsed) {}

pub struct Bk;

impl Bk {
    pub fn b_ok(&self) -> bool {
        true
    }
}

pub trait Blanket {
    fn blanket(&self) -> Bk {
        Bk
    }
}

impl<T> Blanket for T {}

fn via_blanket(resp: &Response) -> bool {
    resp.blanket().b_ok()
}

pub trait Assoc {
    type Out;
    fn assoc(&self) -> Self::Out;
}

impl Assoc for Response {
    type Out = LocalResp;
    fn assoc(&self) -> Self::Out {
        LocalResp
    }
}

fn via_assoc(resp: &Response) -> bool {
    resp.assoc().is_success()
}

fn held(h: ext::Holder<LocalResp>) -> bool {
    h.get().is_success()
}

fn inferred(s: String) -> bool {
    let v = s.parse().unwrap();
    take(&v);
    v.parsed_ok()
}
`;

// Code indexed with the project that a dependency's name can lead to: crates
// the root's manifest names by `path` (one that is no workspace member, a
// member under another key), a `[patch]`ed crate's source, and a module the
// file declares under a dependency's name.
const LOCAL_CRATES: Record<string, string> = {
  'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\nmembers = ["core"]\n\n[dependencies]\nshared = { path = "shared" }\ncore2 = { package = "mycore", path = "core" }\next2 = "1"\npext = "1"\n\n[patch.crates-io]\npext = { path = "third_party/pext" }\n',
  'app/src/lib.rs': `mod shadow;

fn patched_chain(r: pext::PResp) -> bool {
    r.pkid().p_ok()
}

fn patched_cross(r: pext::PResp) -> bool {
    r.code().c_ok()
}

fn shared_chain(r: shared::Resp) -> bool {
    r.status().code_ok()
}

fn cross_chain(r: shared::Resp) -> bool {
    r.other().kid_ok()
}

fn renamed_chain(r: core2::CResp) -> bool {
    r.kid().kid_ok()
}
`,
  'app/shared/Cargo.toml': '[package]\nname = "shared"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nmycore = { path = "../core" }\n',
  'app/shared/src/lib.rs': `pub struct Resp;
pub struct Code;
impl Resp {
    pub fn status(&self) -> Code { Code }
    pub fn other(&self) -> mycore::Kid { mycore::Kid }
}
impl Code {
    pub fn code_ok(&self) -> bool { true }
}
`,
  'app/src/shadow.rs': `pub struct Shadowed;
impl Shadowed {
    pub fn shadow_ok(&self) -> bool { true }
}
mod ext2 {
    pub struct Response;
    impl Response {
        pub fn status(&self) -> super::Shadowed { super::Shadowed }
    }
}
fn shadow_chain(r: ext2::Response) -> bool {
    r.status().shadow_ok()
}
`,
  'app/third_party/pext/Cargo.toml': '[package]\nname = "pext"\nversion = "1.0.0"\nedition = "2021"\n\n[dependencies]\nptypes = { path = "../ptypes" }\n',
  'app/third_party/pext/src/lib.rs': `pub struct PResp;
pub struct PK;
impl PResp {
    pub fn pkid(&self) -> PK { PK }
    pub fn code(&self) -> ptypes::Code { ptypes::Code }
}
impl PK {
    pub fn p_ok(&self) -> bool { true }
}
`,
  'app/third_party/ptypes/Cargo.toml': '[package]\nname = "ptypes"\nversion = "1.0.0"\nedition = "2021"\n',
  'app/third_party/ptypes/src/lib.rs': `pub struct Code;
impl Code {
    pub fn c_ok(&self) -> bool { true }
}
`,
  'app/core/Cargo.toml': '[package]\nname = "mycore"\nversion = "0.1.0"\nedition = "2021"\n',
  'app/core/src/lib.rs': `pub struct CResp;
pub struct Kid;
impl CResp {
    pub fn kid(&self) -> Kid { Kid }
}
impl Kid {
    pub fn kid_ok(&self) -> bool { true }
}
`,
};

async function index(layout: 'ext' | 'local' = 'ext'): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-outside-recv-'));
  const files: Record<string, string> = layout === 'local' ? LOCAL_CRATES : {
    'ext/Cargo.toml': '[package]\nname = "ext"\nversion = "0.1.0"\nedition = "2021"\n',
    'ext/src/lib.rs': EXT,
    'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\next = { path = "../ext" }\n',
    'app/src/lib.rs': APP,
  };
  for (const [rel, text] of Object.entries(files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  }
  cg = await CodeGraph.init(path.join(root, 'app'), { index: true });
  return cg;
}

/** The project functions and methods `fn` calls, by qualified name, sorted. */
function callsOf(graph: CodeGraph, fn: string): string[] {
  const node = graph.getNodesByName(fn).find((n) => n.kind === 'function' || n.kind === 'method');
  expect(node, fn).toBeDefined();
  return graph.getOutgoingEdges(node!.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => graph.getNode(e.target)!.qualifiedName)
    .sort();
}

describe('Rust: a call on an outside crate\'s value (#3483)', () => {
  it('does not link a method of what an outside type returns to a project namesake', async () => {
    const graph = await index();
    expect(callsOf(graph, 'check')).toEqual([]);
    expect(callsOf(graph, 'check_ref')).toEqual([]);
    expect(callsOf(graph, 'check_typed_local').filter((n) => n.startsWith('LocalResp::'))).toEqual([]);
  });

  it('keeps calls whose receiver can be the project type', async () => {
    const graph = await index();
    expect(callsOf(graph, 'local_check')).toEqual(['LocalResp::is_success']);
    expect(callsOf(graph, 'wrapped')).toEqual(['LocalResp::is_success', 'Response::local']);
    expect(callsOf(graph, 'optional')).toEqual(['LocalResp::is_success']);
    expect(callsOf(graph, 'via_assoc')).toEqual(['LocalResp::is_success', 'Response::assoc']);
  });

  // Upstream links these by the one project method of the name. Nothing it can
  // read types them, so this resolver links nothing: a value inferred from a
  // later use, a trait every type implements, and an outside generic's getter.
  it('guesses no project method for a receiver it cannot type', async () => {
    const graph = await index();
    expect(callsOf(graph, 'inferred')).toEqual(['take']);
    expect(callsOf(graph, 'via_blanket')).toEqual([]);
    expect(callsOf(graph, 'held')).toEqual([]);
  });

  it('keeps chains through code a dependency\'s name leads to in the project', async () => {
    // (Upstream leaves out the first call of each chain, on a type its own path names.)
    const graph = await index('local');
    expect(callsOf(graph, 'shared_chain')).toEqual(['Code::code_ok', 'Resp::status']);
    expect(callsOf(graph, 'renamed_chain')).toEqual(['CResp::kid', 'Kid::kid_ok']);
    // A path crate's value of another project crate's type.
    expect(callsOf(graph, 'cross_chain')).toEqual(['Kid::kid_ok', 'Resp::other']);
    expect(callsOf(graph, 'patched_chain')).toEqual(['PK::p_ok', 'PResp::pkid']);
    // …and a crate the patched one depends on.
    expect(callsOf(graph, 'patched_cross')).toEqual(['Code::c_ok', 'PResp::code']);
    expect(callsOf(graph, 'shadow_chain')).toEqual(['Response::status', 'Shadowed::shadow_ok']);
  });

  // As rustc looks a method up: an impl whose receiver type the value has comes
  // first, then one it reaches with one more `&`, then one behind its reference.
  it('takes the impl Rust does, of one for a type and one for a reference to it', async () => {
    const both = (type: string, trait: string, self: string) =>
      `pub trait ${trait} { fn ${trait.toLowerCase()}(${self}) -> u8; }\nimpl ${trait} for ${type} { fn ${trait.toLowerCase()}(${self}) -> u8 { 1 } }\nimpl ${trait} for &${type} { fn ${trait.toLowerCase()}(${self}) -> u8 { 2 } }\n`;
    const calls = (type: string, name: string, methods: string[]) =>
      ['', '&'].map((by) => `fn ${name}_${by ? 'ref' : 'own'}(v: ${by}${type}) { ${methods.map((m) => `v.${m}();`).join(' ')} }\n`).join('');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-probe-'));
    const files: Record<string, string> = {
      'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\next = "1"\n',
      'src/lib.rs': `use ext::Outside;\npub struct Local;\n${both('Outside', 'Borrowed', '&self')}${both('Outside', 'Moved', 'self')}`
        + 'pub trait OnlyMoved { fn only_moved(self) -> u8; }\nimpl OnlyMoved for &Outside { fn only_moved(self) -> u8 { 2 } }\n'
        + 'pub trait OnlyBorrowed { fn only_borrowed(&self) -> u8; }\nimpl OnlyBorrowed for &Outside { fn only_borrowed(&self) -> u8 { 2 } }\n'
        + both('Local', 'Near', '&self') + both('Local', 'Taken', 'self')
        + calls('Outside', 'outside', ['borrowed', 'moved', 'only_moved', 'only_borrowed']) + calls('Local', 'local', ['near', 'taken']),
    };
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    cg = await CodeGraph.init(root, { index: true });
    const lines = files['src/lib.rs']!.split('\n');
    /** `method T` or `method &T`: the impl each call reaches. */
    const reached = (fn: string) => cg!.getOutgoingEdges(cg!.getNodesByName(fn)[0]!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)!)
      .map((n) => `${n.name} ${lines[n.startLine - 1]!.includes('for &') ? '&T' : 'T'}`);
    expect(reached('outside_own')).toEqual(['borrowed T', 'moved T', 'only_moved &T']);
    expect(reached('outside_ref')).toEqual(['borrowed T', 'moved &T', 'only_moved &T', 'only_borrowed &T']);
    expect(reached('local_own')).toEqual(['near T', 'taken T']);
    expect(reached('local_ref')).toEqual(['near T', 'taken &T']);
  });

  it("reads an associated type that is the impl's own parameter where the call names it", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-assoc-'));
    const files: Record<string, string> = {
      'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': 'pub mod held;\npub mod models;\nuse crate::held::{Assoc, Wrapper};\nuse crate::models::Resp;\npub fn go(w: Wrapper<Resp>) -> bool { w.assoc().is_success() }\n',
      'src/models.rs': 'pub struct Resp;\nimpl Resp { pub fn is_success(&self) -> bool { true } }\n',
      'src/held.rs': 'pub struct Resp;\nimpl Resp { pub fn is_success(&self) -> bool { false } }\npub struct Wrapper<T>(pub T);\npub trait Assoc { type Out; fn assoc(&self) -> Self::Out; }\nimpl<T> Assoc for Wrapper<T> { type Out = T; fn assoc(&self) -> Self::Out { todo!() } }\n',
    };
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    cg = await CodeGraph.init(root, { index: true });
    const go = cg.getNodesByName('go')[0]!;
    expect(cg.getOutgoingEdges(go.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!).filter((n) => n.name === 'is_success').map((n) => n.filePath)).toEqual(['src/models.rs']);
  });

  it('and where the receiver got its type, not where the call is made', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-assoc-at-'));
    const resp = (answer: boolean) => `pub struct Resp;\nimpl Resp { pub fn is_success(&self) -> bool { ${answer} } }\n`;
    const files: Record<string, string> = {
      'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': 'pub mod held;\npub mod models;\npub mod api;\npub mod other;\n',
      'src/models.rs': resp(true),
      'src/held.rs': `${resp(false)}pub struct Wrapper<T>(pub T);\npub trait Assoc { type Out; fn assoc(&self) -> Self::Out; }\nimpl<T> Assoc for Wrapper<T> { type Out = T; fn assoc(&self) -> Self::Out { todo!() } }\nmod inner {\n    use crate::models::Resp;\n    use super::{Assoc, Wrapper};\n    fn in_a_module(w: Wrapper<Resp>) -> bool { w.assoc().is_success() }\n}\n`,
      'src/api.rs': 'use crate::held::Wrapper;\nuse crate::models::Resp;\npub fn helper() -> Wrapper<Resp> { todo!() }\n',
      'src/other.rs': `use crate::api::helper;\nuse crate::held::Assoc;\n${resp(false)}pub fn go() -> bool { helper().assoc().is_success() }\n`,
    };
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    cg = await CodeGraph.init(root, { index: true });
    const reached = (fn: string) => cg!.getOutgoingEdges(cg!.getNodesByName(fn)[0]!.id).filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)!).filter((n) => n.name === 'is_success').map((n) => n.filePath);
    expect(reached('go')).toEqual(['src/models.rs']);
    expect(reached('in_a_module')).toEqual(['src/models.rs']);
  });
});
