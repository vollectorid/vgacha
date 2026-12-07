## What and why

<!-- What the change does, and why. Link the issue it closes, if any. -->

## Checklist

- [ ] Tests added or updated (AGENTS.md, "Where each kind of test goes").
- [ ] If the interface changed (instruction, accounts, arguments, layout, event, error), the IDL is regenerated (`npm run idl`), the SDK regenerated (`npm run generate`) and its helpers updated.
- [ ] If what an instruction does changed, the sequence fuzzer's model (`programs/vgacha/tests/fuzz_sequences/model.rs`) is updated and the fuzzer has been run (`npm run fuzz`, after `scripts/vgacha/fuzz-prepare.sh`). It needs a mainnet RPC, so say below if you could not run it.
- [ ] Account layouts only grow at the end, and errors and events are only appended.
- [ ] A new instruction checks the freeze first, or is listed in `GOVERNANCE` (`programs/vgacha/src/freeze_coverage.rs`).
- [ ] Constants repeated off chain (in the SDK) are updated along with `constants.rs`.
- [ ] `CHANGELOG.md` (program, under Unreleased) or `packages/vgacha/sdk/CHANGELOG.md` is updated for user-visible changes.
- [ ] No keys, RPC URLs with API keys or `.env` files.

## How it was tested

<!-- The commands you ran, and anything CI cannot run (see "Tests" in CONTRIBUTING.md). -->
