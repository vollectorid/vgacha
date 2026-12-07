//! The draw tree: a Fenwick tree over page weights (root) and slot weights
//! (each page).

use crate::*;

// Fenwick tree over `n` leaves (n a power of two), 1-indexed in `tree`.

/// Add `weight` to a leaf, or subtract it (`add` false); fails on overflow or underflow.
pub(crate) fn fw_update(tree: &mut [u64], n: usize, leaf: usize, weight: u64, add: bool) -> Result<()> {
    require!(leaf < n, VGachaError::Overflow);
    let mut i = leaf + 1;
    while i <= n {
        tree[i] = if add { tree[i].checked_add(weight) } else { tree[i].checked_sub(weight) }
            .ok_or(VGachaError::Overflow)?;
        i += i & i.wrapping_neg();
    }
    Ok(())
}

/// Sum of the leaves before `end_exclusive`.
pub(crate) fn fw_prefix(tree: &[u64], end_exclusive: usize) -> u64 {
    let (mut i, mut s) = (end_exclusive, 0u64);
    while i > 0 {
        s += tree[i];
        i -= i & i.wrapping_neg();
    }
    s
}

/// One leaf's weight.
pub(crate) fn fw_point(tree: &[u64], leaf: usize) -> u64 {
    fw_prefix(tree, leaf + 1) - fw_prefix(tree, leaf)
}

/// The leaf whose cumulative-weight interval contains `target`, and the
/// remainder of `target` inside that leaf. Needs target < total weight.
pub(crate) fn fw_find(tree: &[u64], n: usize, mut target: u64) -> (usize, u64) {
    let (mut pos, mut step) = (0usize, n);
    while step > 0 {
        let next = pos + step;
        if next <= n && tree[next] <= target {
            pos = next;
            target -= tree[next];
        }
        step >>= 1;
    }
    (pos, target)
}
