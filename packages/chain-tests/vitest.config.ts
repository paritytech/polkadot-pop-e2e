import { defineConfig } from "vitest/config";
import OrderedSequencer from "./src/tests/test-sequencer.ts";
import { ATTESTATION_TIMEOUT_MS } from "./src/lib/attestation-budget.ts";

export default defineConfig({
  test: {
    // Broad include lets vitest discover both the main functional
    // suite and the health probes; npm scripts in package.json pick
    // exactly which files to run so probes and suite stay separate.
    include: ["src/tests/**/*.test.ts"],
    setupFiles: ["src/tests/setup.ts"],
    testTimeout: 300_000,
    // Whichever beforeAll calls ensureAttested() first pays a fresh attestation.
    hookTimeout: ATTESTATION_TIMEOUT_MS,
    reporters: ["default", "junit", "./src/tests/reporter.ts"],
    outputFile: { junit: "./test-results/junit.xml" },
    pool: "forks",
    maxWorkers: 1,
    // The DUB health probe seeds an attested account via `ensureAttested()`
    // in attested-fixture.ts; later files reuse its cached account, or
    // fail fast off its cached `[dub-cascade]` rejection. That module state
    // only survives across files when they share one VM context. Safe
    // because no test file mutates shared module exports.
    isolate: false,
    // Also pin to sequential file execution. With `maxWorkers: 1` we
    // get one process; without this option vitest can still parallelise
    // files inside that process via tinypool. JUnit timestamps on the
    // 2026-05-25 run show all six files reporting the same suite-start
    // millisecond — they were running concurrently, so the probe and
    // dependent files raced for DUB registration instead of the probe
    // running first and seeding the cache.
    fileParallelism: false,
    bail: 0,
    // Vitest's default sequencer prioritises previously-failed files
    // first then sorts by duration descending — great for CI fail-fast,
    // wrong for us because we depend on a strict probe → feature
    // ordering (chain-health → ring-health → dub-health →
    // ring-inclusion → feature suites). The custom sequencer below
    // enforces that order deterministically across runs and ignores
    // failed-first heuristics. See src/tests/test-sequencer.ts.
    sequence: {
      sequencer: OrderedSequencer,
    },
  },
});
