//! The folders a project's tool configs put on Python's import path: pytest's
//! `pythonpath` and Pyright's `extraPaths` (upstream #3470).

use super::*;

/// The `[table]` sections of a TOML or INI file, with the body under each. A
/// TOML `[[array.of.tables]]` header ends the table before it and keeps its
/// brackets, so a key of its entries reads as no key of that table.
pub(super) fn tables(content: &str) -> Vec<(String, &str)> {
    let headers: Vec<_> = re!(r"(?m)^[ \t]*(\[\[[^\[\]\n]+\]\]|\[[^\[\]\n]+\])[ \t]*(?:#.*)?\r?$").captures_iter(content).collect();
    let mut out = Vec::new();
    for (k, header) in headers.iter().enumerate() {
        let end = headers.get(k + 1).map_or(content.len(), |next| next.get(0).unwrap().start());
        let name = header[1].trim_matches(['[', ']']).trim().replace(['\'', '"'], "");
        out.push((if header[1].starts_with("[[") { format!("[[{name}]]") } else { name }, &content[header.get(0).unwrap().end()..end]));
    }
    out
}

/// The import paths the configs of one folder declare, as written. Each tool's
/// files are read as the tool reads them, so a setting it ignores declares
/// nothing. `read` gives a file of the folder by name.
pub(super) fn declared_import_paths(read: &mut dyn FnMut(&str) -> Option<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for path in pytest_python_path(read).into_iter().chain(pyright_extra_paths(read)) {
        if !path.is_empty() && !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

/// pytest takes one config file: the first of its own four that exists,
/// whatever it holds, then the first of three shared ones with its table.
fn pytest_python_path(read: &mut dyn FnMut(&str) -> Option<String>) -> Vec<String> {
    const FILES: [(&str, &[&str]); 7] = [
        ("pytest.toml", &["pytest"]),
        (".pytest.toml", &["pytest"]),
        ("pytest.ini", &["pytest"]),
        (".pytest.ini", &["pytest"]),
        ("pyproject.toml", &["tool.pytest", "tool.pytest.ini_options"]),
        ("tox.ini", &["pytest"]),
        ("setup.cfg", &["tool:pytest"]),
    ];
    for (k, (file, names)) in FILES.iter().enumerate() {
        let Some(text) = read(file) else { continue };
        let bodies: Vec<&str> = tables(&text).into_iter().filter(|(name, _)| names.contains(&name.as_str())).map(|(_, body)| body).collect();
        if k < 4 || !bodies.is_empty() {
            return bodies.into_iter().flat_map(|body| if file.ends_with(".toml") { toml_paths(body, "pythonpath", true) } else { ini_paths(body) }).collect();
        }
    }
    Vec::new()
}

/// Pyright and BasedPyright take `pyrightconfig.json`, and their tables of
/// `pyproject.toml` only without one.
fn pyright_extra_paths(read: &mut dyn FnMut(&str) -> Option<String>) -> Vec<String> {
    if let Some(json) = read("pyrightconfig.json") {
        return json_paths(&json);
    }
    let Some(text) = read("pyproject.toml") else { return Vec::new() };
    let ours = tables(&text).into_iter().filter(|(name, _)| matches!(name.as_str(), "tool.pyright" | "tool.basedpyright"));
    ours.flat_map(|(_, body)| toml_paths(body, "extraPaths", false)).collect()
}

/// The string that opens `text`, and what follows it. A double-quoted one
/// escapes the character after a backslash.
fn quoted(text: &str) -> Option<(String, &str)> {
    let quote = text.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let mut value = String::new();
    let mut chars = text.char_indices().skip(1);
    while let Some((at, c)) = chars.next() {
        match c {
            '\n' | '\r' => return None,
            _ if c == quote => return Some((value, &text[at + 1..])),
            '\\' if quote == '"' => value.push(chars.next()?.1),
            _ => value.push(c),
        }
    }
    None
}

/// The strings of the TOML value of `key` in a table: an array's items, or the
/// words of a plain string where `words` (pytest's, kept from its INI form).
fn toml_paths(body: &str, key: &str, words: bool) -> Vec<String> {
    let line = re!(r#"(?m)^[ \t]*["']?([A-Za-z]+)["']?[ \t]*=[ \t]*"#);
    let Some(at) = line.captures_iter(body).find(|m| &m[1] == key).map(|m| m.get(0).unwrap().end()) else { return Vec::new() };
    let Some(mut rest) = body[at..].strip_prefix('[') else {
        return quoted(&body[at..]).filter(|_| words).map_or(Vec::new(), |(value, _)| value.split_whitespace().map(str::to_string).collect());
    };
    let mut out = Vec::new();
    loop {
        rest = rest.trim_start_matches([',', ' ', '\t', '\r', '\n']);
        if rest.starts_with('#') {
            rest = rest.find('\n').map_or("", |end| &rest[end..]);
            continue;
        }
        let Some((item, after)) = quoted(rest) else { return out };
        out.push(item);
        rest = after;
    }
}

/// The paths of an INI `pythonpath`: words over the value's line and the
/// indented lines after it, quotes around a path with a space, comments out.
fn ini_paths(body: &str) -> Vec<String> {
    let Some(value) = re!(r"(?m)^pythonpath[ \t]*[=:](.*(?:\r?\n[ \t]+.*)*)").captures(body) else { return Vec::new() };
    let mut out = Vec::new();
    for line in value[1].lines().map(str::trim).filter(|line| !line.starts_with(['#', ';'])) {
        let line = re!(r"\s[#;].*$").replace(line, "");
        for word in re!(r#""([^"]*)"|'([^']*)'|(\S+)"#).captures_iter(&line) {
            out.push((1..4).find_map(|k| word.get(k)).map_or("", |m| m.as_str()).to_string());
        }
    }
    out
}

/// The strings of `extraPaths` at the top of a JSON object, which may hold
/// comments and trailing commas.
fn json_paths(text: &str) -> Vec<String> {
    let (mut rest, mut depth) = (text, 0usize);
    let (mut out, mut inside) = (Vec::new(), false);
    while let Some(c) = rest.chars().next() {
        if c == '"' {
            let Some((value, after)) = quoted(rest) else { return Vec::new() };
            rest = after;
            if inside && depth == 2 {
                out.push(value);
            } else if depth == 1 && value == "extraPaths" {
                inside = re!(r"^\s*:\s*\[").is_match(rest);
            }
            continue;
        }
        if rest.starts_with("//") {
            rest = rest.find('\n').map_or("", |end| &rest[end..]);
            continue;
        }
        if rest.starts_with("/*") {
            rest = rest.find("*/").map_or("", |end| &rest[end + 2..]);
            continue;
        }
        match c {
            '{' | '[' => depth += 1,
            '}' | ']' => {
                depth = depth.saturating_sub(1);
                inside &= depth > 1;
            }
            _ => {}
        }
        rest = &rest[c.len_utf8()..];
    }
    if depth == 0 { out } else { Vec::new() }
}

/// The folder a declared path names, and the folder whose code it answers:
/// `service`, which holds the config, or on the way down a folder `apart` such
/// as `tests/`, whose helpers are not the application's modules. None for a
/// path that leaves the project or isn't relative.
pub(super) fn import_root_at(service: &str, written: &str, apart: fn(&str) -> bool) -> Option<(String, String)> {
    let written = written.trim().replace('\\', "/");
    if written.is_empty() || written.starts_with(['/', '~']) || written.contains(['$', ':']) {
        return None;
    }
    let mut root: Vec<&str> = service.split('/').filter(|s| !s.is_empty()).collect();
    for part in written.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(root.pop()?),
            _ => root.push(part),
        }
    }
    let own = service.split('/').filter(|s| !s.is_empty()).count();
    let below = root.join("/") == service || service.is_empty() || root.join("/").starts_with(&format!("{service}/"));
    let reach = (own + 1..=root.len()).filter(|_| below).map(|n| root[..n].join("/")).find(|dir| apart(dir));
    Some((root.join("/"), reach.unwrap_or_else(|| service.to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(files: &[(&str, &str)]) -> Vec<String> {
        declared_import_paths(&mut |name| files.iter().find(|(file, _)| *file == name).map(|(_, text)| text.to_string()))
    }

    #[test]
    fn nothing_where_no_file_configures_either_tool() {
        assert!(paths(&[]).is_empty());
        assert!(paths(&[("pyproject.toml", "[project]\nname = \"x\"\n"), ("setup.cfg", "[metadata]\nname = x\n"), ("tox.ini", "[tox]\nenvlist = py\n")]).is_empty());
    }

    #[test]
    fn toml_arrays_and_strings() {
        let array = "[tool.pytest.ini_options]\npythonpath = [ # all of them\n  'one',\n  \"two]\", # with a bracket\n  \"three\\\\four\",\n]\ntestpaths = [\"tests\"]\n";
        assert_eq!(paths(&[("pyproject.toml", array)]), ["one", "two]", "three\\four"]);
        assert_eq!(paths(&[("pyproject.toml", "[tool.pytest.ini_options]\npythonpath = \"one  two\"\n")]), ["one", "two"]);
        assert_eq!(paths(&[("pyproject.toml", "[tool.pytest.ini_options]\npythonpath = 'one'\n")]), ["one"]);
    }

    #[test]
    fn ini_values() {
        assert_eq!(paths(&[("pytest.ini", "[pytest]\npythonpath = one two\n")]), ["one", "two"]);
        assert_eq!(paths(&[("pytest.ini", "[pytest]\npythonpath: one\n")]), ["one"]);
        let lines = "[pytest]\npythonpath =\n    one\n    ; not this\n    \"two three\"\ntestpaths = tests\n";
        assert_eq!(paths(&[("pytest.ini", lines)]), ["one", "two three"]);
    }

    #[test]
    fn a_key_only_in_the_table_of_the_tool() {
        assert!(paths(&[("pyproject.toml", "[tool.pytest.ini_options]\naddopts = \"-q\"\n\n[tool.ruff]\npythonpath = [\"no\"]\n")]).is_empty());
        assert!(paths(&[("pyproject.toml", "[tool.pyright]\nstrict = [\"a\"]\n\n[[tool.pyright.executionEnvironments]]\nroot = \"a\"\nextraPaths = [\"no\"]\n")]).is_empty());
        assert!(paths(&[("pytest.ini", "[other]\npythonpath = no\n\n[pytest]\naddopts = -q\n")]).is_empty());
    }

    #[test]
    fn the_first_config_file_of_pytest_and_no_other() {
        let all = [
            ("pytest.toml", "[pytest]\npythonpath = [\"a\"]\n"),
            (".pytest.toml", "[pytest]\npythonpath = [\"b\"]\n"),
            ("pytest.ini", "[pytest]\npythonpath = c\n"),
            (".pytest.ini", "[pytest]\npythonpath = d\n"),
            ("pyproject.toml", "[tool.pytest.ini_options]\npythonpath = [\"e\"]\n"),
            ("tox.ini", "[pytest]\npythonpath = f\n"),
            ("setup.cfg", "[tool:pytest]\npythonpath = g\n"),
        ];
        for (k, letter) in ["a", "b", "c", "d", "e", "f", "g"].iter().enumerate() {
            assert_eq!(paths(&all[k..]), [*letter]);
        }
        assert!(paths(&[&[("pytest.toml", "")], &all[1..]].concat()).is_empty());
        assert!(paths(&[("pytest.ini", ""), all[5]]).is_empty());
        assert_eq!(paths(&[("pyproject.toml", "[project]\nname = \"x\"\n"), ("tox.ini", "[tox]\nenvlist = py\n"), all[6]]), ["g"]);
    }

    #[test]
    fn pyrightconfig_before_pyproject() {
        let toml = ("pyproject.toml", "[tool.pyright]\nextraPaths = [\"a\"]\n\n[tool.basedpyright]\nextraPaths = [\"b\"]\n");
        assert_eq!(paths(&[toml]), ["a", "b"]);
        assert_eq!(paths(&[toml, ("pyrightconfig.json", "{ \"extraPaths\": [\"c\"] }")]), ["c"]);
        assert!(paths(&[toml, ("pyrightconfig.json", "{}")]).is_empty());
    }

    #[test]
    fn only_strings_at_the_top_of_pyrightconfig() {
        let nested = "{ \"executionEnvironments\": [{ \"root\": \"a\", \"extraPaths\": [\"no\"] }], \"extraPaths\": [\"yes\", 3, null] }";
        assert_eq!(paths(&[("pyrightconfig.json", nested)]), ["yes"]);
        assert!(paths(&[("pyrightconfig.json", "{ \"extraPaths\": \"one\" }")]).is_empty());
        assert!(paths(&[("pyrightconfig.json", "{ not json")]).is_empty());
        assert_eq!(paths(&[("pyrightconfig.json", "{ /* \"extraPaths\": [\"no\"] */\n// \"\n\"extraPaths\": [\"yes\",], \"ignore\": [\"no\"] }")]), ["yes"]);
    }

    #[test]
    fn the_paths_of_both_tools_once_each() {
        let toml = "[tool.pytest.ini_options]\npythonpath = [\"server\", \"lib\"]\n[tool.pyright]\nextraPaths = [\"lib\", \"server\", \"more\"]\n";
        assert_eq!(paths(&[("pyproject.toml", toml)]), ["server", "lib", "more"]);
    }
}
