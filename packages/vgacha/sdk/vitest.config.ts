import { configDefaults, defineConfig } from "vitest/config";

// Every test file belongs to one project. "unit" holds whatever runs offline
// as it is, so a new test file is in `npm test` without being listed. The
// others need something first and run only when named, "bundle" a build
// (npm run build) and "chain" a local validator.
const needsBuild = ["test/bundle.test.ts"];
const needsChain = ["test/validator.test.ts"];

export default defineConfig({
  test: {
    testTimeout: 120_000,
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [...configDefaults.exclude, ...needsBuild, ...needsChain] } },
      { extends: true, test: { name: "bundle", include: needsBuild } },
      { extends: true, test: { name: "chain", include: needsChain } },
    ],
  },
});
