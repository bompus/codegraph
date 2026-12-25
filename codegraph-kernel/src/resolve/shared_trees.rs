//! Parsed trees shared by the resolvers of one process.
//!
//! A full index links on several worker threads, each with a resolver of its
//! own. Neighbouring chunks of one file's references go to different workers,
//! and each of them asks for the same tree within moments of the others.

use std::sync::{Arc, Mutex, OnceLock, Weak};
use tree_sitter::Tree;

/// Trees kept at once: enough for the chunks that all workers have in hand.
const KEPT: usize = 64;

struct Entry {
    language: String,
    text: String,
    /// Filled by the first thread to ask; the others wait for it.
    tree: OnceLock<Option<Tree>>,
}

#[derive(Default)]
pub(super) struct SharedTrees {
    /// Most recently used last.
    recent: Mutex<Vec<Arc<Entry>>>,
}

impl SharedTrees {
    /// The trees every open resolver of this process shares. The last resolver
    /// to close frees them.
    pub(super) fn open() -> Arc<Self> {
        static OPEN: Mutex<Weak<SharedTrees>> = Mutex::new(Weak::new());
        let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
        open.upgrade().unwrap_or_else(|| {
            let trees = Arc::new(Self::default());
            *open = Arc::downgrade(&trees);
            trees
        })
    }

    /// `text` parsed as `language`. None when it can't be parsed.
    pub(super) fn parse(self: &Arc<Self>, text: &str, language: &str) -> Option<Tree> {
        let parse = || crate::tree::parse_with_cached_parser(text, language).ok();
        // The only resolver has nobody to share with.
        if Arc::strong_count(self) == 1 { return parse(); }
        let (entry, evicted) = {
            let mut recent = self.recent.lock().unwrap_or_else(|e| e.into_inner());
            let found = recent.iter().rposition(|e| e.text == text && e.language == language);
            let evicted = (found.is_none() && recent.len() >= KEPT).then(|| recent.remove(0));
            let entry = match found {
                Some(at) => recent.remove(at),
                None => Arc::new(Entry { language: language.into(), text: text.into(), tree: OnceLock::new() }),
            };
            recent.push(entry.clone());
            (entry, evicted)
        };
        // Freeing a tree walks it: not while the others wait for the lock.
        drop(evicted);
        entry.tree.get_or_init(parse).clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Copies of one tree share their nodes, all but the root.
    fn nodes(tree: &Option<Tree>) -> usize { tree.as_ref().unwrap().root_node().child(0).unwrap().id() }

    #[test]
    fn resolvers_share_a_tree_of_the_same_text() {
        let trees = Arc::new(SharedTrees::default());
        let other = trees.clone();
        let text = "const a = 1;";
        let first = trees.parse(text, "typescript");
        let second = std::thread::spawn(move || other.parse(text, "typescript")).join().unwrap();
        let _open = trees.clone();
        assert_eq!(nodes(&first), nodes(&second));
        assert_ne!(nodes(&first), nodes(&trees.parse("const b = 1;", "typescript")));
        assert_ne!(nodes(&first), nodes(&trees.parse(text, "javascript")));
    }

    #[test]
    fn the_least_recently_used_tree_goes_first() {
        let trees = Arc::new(SharedTrees::default());
        let _other = trees.clone();
        let text = |i: usize| format!("const a = {i};");
        for i in 0..KEPT { trees.parse(&text(i), "typescript"); }
        trees.parse(&text(0), "typescript");
        trees.parse(&text(KEPT), "typescript");
        let recent = trees.recent.lock().unwrap();
        assert_eq!(recent.len(), KEPT);
        assert!(recent.iter().any(|e| e.text == text(0)));
        assert!(!recent.iter().any(|e| e.text == text(1)));
    }

    #[test]
    fn a_lone_resolver_keeps_nothing() {
        let trees = Arc::new(SharedTrees::default());
        assert!(trees.parse("const a = 1;", "typescript").is_some());
        assert!(trees.recent.lock().unwrap().is_empty());
    }
}
