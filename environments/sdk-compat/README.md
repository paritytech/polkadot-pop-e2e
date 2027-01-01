## Purpose

With this CLI tool we want to detect potential incompatibilities of runtime upgrades with downstream JS/TS consumers.


## Scope

This CLI scans selected JavaScript/TypeScript code for chain accesses through PAPI. For the entries it identifies, it checks the live and candidate runtime metadata against the metadata used to generate the consumer’s existing PAPI descriptors.

**The descriptor metadata is not necessarily the live runtime metadata.** Descriptors stay pinned until the consumer updates them, while the chain may have undergone several upgrades:

```text
 Consumer’s descriptors → generated from runtime v1
 Live chain             → running runtime v2
 Candidate upgrade      → runtime v3
```

Checking both v2 and v3 against the consumer’s v1 expectations distinguishes incompatibilities introduced by the candidate from mismatches already present on the live chain.


## Approach

```mermaid
flowchart TD
    A["Collect requirements"] --> B["Check compatibility"]
    B --> C["Build the report"]
```

1. **Collect requirements.** Identify the consumer’s PAPI chain accesses and their expected types using its existing descriptor metadata.
2. **Check compatibility.** Evaluate live and candidate independently against those requirements.
3. **Build the report.** Distinguish SDK regressions from existing mismatches and show what changed between live and candidate.

## Results and limits

The tool produces Markdown and JSON reports containing:
- Compatibility results for the live and candidate runtimes.
- New or worsened incompatibilities, distinguished from existing mismatches.
- A metadata diff showing changes within the checked scope.

This tool checks metadata compatibility, not runtime behavior. A runtime upgrade can remain compatible at the metadata level while changing behavior the consumer relies on. Coverage also depends on which PAPI accesses the scanner can identify.

See [Technical design](DESIGN.md) for how each step works, including which access patterns the scanner detects and which it misses.


# Q&A
## Why not just run TSC?

We could go into the SDK's, replace the descriptors with the updated runtime descriptors, but it could lead to not reporting breaking changes.

Suppose the SDK exports:

```ts
export async function totalScore() {
  return chain.individuality.query.Score.Total.getValue();
}
```

The runtime changes `Score.Total` from `u128` to `u32`.

### Regenerate descriptors and run TSC

Both versions compile successfully under `--strict`. However, their emitted declarations differ:

```ts
// Original descriptors
export declare function totalScore(): Promise<bigint>;

// Candidate descriptors
export declare function totalScore(): Promise<number>;
```

**The SDK builds, but its public contract changed.** Existing consumers expecting a `bigint` are not checked when compiling the SDK alone.

### Current SDK compatibility check

Keeping the published SDK’s metadata as the expectation, the result was:

```text
Live:      Identical
Candidate: Incompatible
Verdict:   breaking
```

It catches the mismatch between what the **existing SDK expects** and what the candidate runtime provides.

## Testing

Run `pnpm test:sdk-compat` from the repository root after installing dependencies.
`pnpm test:environments` also runs this suite. Tests that need real runtimes and SDK sources
skip when the local `fixtures/` directory is absent.

For the full suite, sign in to the GitHub CLI and run these commands from the repository root.

```sh
bash environments/sdk-compat/fetch-fixtures.sh
pnpm test:sdk-compat
```

The [fixture script](fetch-fixtures.sh) downloads three pinned Paseo runtime releases
and two product-sdk source snapshots with their original metadata. It uses `gh`, `curl`
and `tar`. The fixtures are gitignored.

The [`sdk-compat` CI job](../../.github/workflows/ci.yml) runs the full suite on pull
requests and pushes to `main`. It caches the fixtures and checks the required files on
every run. Changing the fixture script invalidates the cache.

These tests check the compatibility tool against known outcomes. The Release Gate's
comparison of a new runtime candidate with SDK consumers remains advisory.
