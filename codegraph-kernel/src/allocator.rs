//! mimalloc for the addon's Rust code and for tree-sitter's trees. An index
//! peaks lower than with the system's allocator: a dozen threads allocate at
//! once, and what one frees another can reuse.
//!
//! SQLite keeps the system's allocator, and nothing here is exported: Node, Bun
//! and other addons keep their own.

use std::ffi::c_void;

use libmimalloc_sys::{mi_free, mi_malloc, mi_realloc, mi_zalloc};

#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// tree-sitter writes to what it is given without a look, so out of memory has
/// to end the process here, as in the functions these replace.
fn given(block: *mut c_void) -> *mut c_void {
    if block.is_null() {
        eprintln!("codegraph-kernel: out of memory while parsing");
        std::process::abort();
    }
    block
}

unsafe extern "C" fn malloc(size: usize) -> *mut c_void {
    given(unsafe { mi_malloc(size) })
}

unsafe extern "C" fn calloc(count: usize, size: usize) -> *mut c_void {
    given(count.checked_mul(size).map_or(std::ptr::null_mut(), |bytes| unsafe { mi_zalloc(bytes) }))
}

unsafe extern "C" fn realloc(block: *mut c_void, size: usize) -> *mut c_void {
    given(unsafe { mi_realloc(block, size) })
}

/// Runs once, as the addon is loaded: tree-sitter frees with the functions set
/// last, so no tree may exist before.
#[napi_derive::module_init]
fn use_for_trees() {
    unsafe { tree_sitter::set_allocator(Some(malloc), Some(calloc), Some(realloc), Some(mi_free)) };
}
