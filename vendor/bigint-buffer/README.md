# bigint-buffer, pure JS

`@solana/spl-token` reads and writes u64 amounts through
`@solana/buffer-layout-utils`, which depends on `bigint-buffer` 1.1.5. That
package is unmaintained, and its native addon has an unpatched buffer
overflow in `toBigIntLE()` (GHSA-3gc7-fjrx-p6mg). The package already ships a
pure-JS implementation it falls back to whenever the addon does not load.
This directory is that implementation alone, unchanged, so the addon is never
built or loaded.

A `package.json` that installs `@solana/spl-token` (directly or through
another package) takes this copy instead of the registry package with a
`file:` dependency on this directory and an `overrides` entry
(`"bigint-buffer": "$bigint-buffer"`), as the governance scripts' does
(`scripts/vgacha/governance/package.json`). `install-links=true` in its
`.npmrc` makes npm copy it into `node_modules` rather than link it, so it
ships like any other dependency.

Its version, 1.1.6-purejs.0, marks it as this copy rather than the registry's
1.1.5, which carries the addon.

The original is https://github.com/no2chem/bigint-buffer (Apache-2.0, see
[LICENSE](LICENSE)).
