//! The guardian freeze leaves no gap. Every instruction either calls `not_frozen`
//! before anything else, or is a governance instruction (settings, releases, the
//! guardian, the admin handover, growing an account) that must keep working for a
//! fix to land. A new instruction fails this test until it is put on one side.

/// The instructions that keep working while the pool is frozen, and why.
const GOVERNANCE: &[&str] = &[
    "initialize",          // the pool's setup, once
    "set_params",          // the admin, behind its time lock
    "record_release",      // the code multisig's record of the fix
    "set_vrf_key",         // the admin, only with no pull pending
    "set_guardian",        // the admin names or replaces the guardian
    "set_keeper",          // the admin's keeper settings (no money moves)
    "grow_account",        // only adds zeroed bytes, paid by its sender
    "guardian_pause",      // the guardian's other brake
    "guardian_freeze",     // refused while frozen by its own rule
    "lift_freeze",         // the admin ends the freeze
    "propose_admin",       // the admin's handover
    "accept_admin",
    "allow_collection",    // the admin's collections (no collectible moves)
    "disallow_collection",
];

const CHECK: &str = "ctx.accounts.config.not_frozen(Clock::get()?.unix_timestamp)?;";

/// Each instruction of the program module and the first statement of its body (comments skipped).
fn instructions() -> Vec<(String, String)> {
    let src = include_str!("lib.rs");
    let start = src.find("pub mod vgacha {").expect("the program module");
    let body = &src[start..];
    let mut out = Vec::new();
    let mut rest = body;
    while let Some(i) = rest.find("\n    pub fn ") {
        let after = &rest[i + "\n    pub fn ".len()..];
        let name: String = after.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
        let open = after.find("{\n").expect("a body");
        let first = after[open + 2..]
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with("//"))
            .unwrap_or("")
            .to_string();
        out.push((name, first));
        rest = &after[open..];
    }
    out
}

#[test]
fn every_instruction_is_frozen_or_governance() {
    let all = instructions();
    assert!(all.len() >= 30, "found only {} instructions", all.len());
    let mut misplaced = Vec::new();
    for (name, first) in &all {
        let governance = GOVERNANCE.contains(&name.as_str());
        let checks = first == CHECK;
        if governance && checks {
            misplaced.push(format!("{name}: governance, yet refused while frozen"));
        } else if !governance && !checks {
            misplaced.push(format!("{name}: not refused while frozen (its first statement must be the freeze check), nor governance"));
        }
    }
    for g in GOVERNANCE {
        assert!(all.iter().any(|(n, _)| n == g), "{g} is listed as governance but is no instruction");
    }
    assert!(misplaced.is_empty(), "instructions on the wrong side of the freeze:\n  {}", misplaced.join("\n  "));
}

#[test]
fn what_the_pause_leaves_open_is_frozen() {
    // These keep working while paused, so they must stop while frozen. Checking
    // them by name also proves the parser finds them.
    let all = instructions();
    for must in ["withdraw", "finish_withdraw", "claim", "claim_many", "claim_owed", "settle", "fulfill_pull",
                 "fulfill_beacon", "fulfill_fallback", "refund_pull", "relist", "set_value", "sweep_fees", "strand_leaving", "evict_blocked", "rest",
                 "open_reprice_window", "end_reprice_window", "reclaim_rent"] {
        let (_, first) = all.iter().find(|(n, _)| n == must).unwrap_or_else(|| panic!("{must} not found"));
        assert_eq!(first, CHECK, "{must} is not refused while frozen");
    }
    assert_eq!(all.iter().filter(|(_, f)| f == CHECK).count(), all.len() - GOVERNANCE.len());
}
