// The artifact summing the release gate's runtime-diff-summary job runs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dirname, 'sum-reports.ts');
const ARTIFACT = 'release-gate-sdk-compat-previewnet-target';
const OTHER = 'release-gate-sdk-compat-paseo-next-v2-target';
// What `capture candidate` writes. Its being there says the runtimes were captured.
const CAPTURED = 'people=candidate/people.wasm\n';
const report = (summary) => ({ schemaVersion: 1, chains: [], summary });
const chain = (name, breaking = 0, lockViolations = 0) => ({ chain: name, breaking, lockViolations });
const BREAKING = report({ breaking: 1, lockViolations: 0, unknown: 0, chains: [chain('individuality', 1)] });
const written = (breaking, lockViolations, unknown) =>
  `breaking=${breaking}\nlock_violations=${lockViolations}\nunknown=${unknown}\n`;

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const outFile = () => path.join(tmp('gh-out-'), 'out');

// Writes one artifact directory under `root`, one file per `files` key (keys may nest).
// A string body is written raw, anything else as JSON.
function artifact(root, name, files) {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, name, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  }
}

// Runs the script with `args`. `out` is GITHUB_OUTPUT's file, or null for none.
function run(args, { out = null } = {}) {
  const env = { ...process.env };
  delete env.GITHUB_OUTPUT;
  if (out) env.GITHUB_OUTPUT = out;
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
  const output = out && fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, written: output };
}

const has = (text, part) => assert.ok(text.includes(part), text);

describe('sum-reports', () => {
  it('sums breaking, version-lock violations and unknown over every artifact, walking into subdirectories', () => {
    const root = tmp('sum-reports-');
    artifact(root, ARTIFACT, {
      'nested/candidate.env': CAPTURED,
      'nested/report.json': report({
        breaking: 2,
        lockViolations: 1,
        unknown: 1,
        chains: [chain('individuality', 2, 1), { ...chain('asset-hub'), error: 'no live runtime' }],
      }),
    });
    artifact(root, OTHER, { 'candidate.env': CAPTURED });
    const result = run([root], { out: outFile() });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.written, written(2, 1, 2));
    has(result.stdout, '**2 breaking, 1 version-lock violation, 2 unknown** across 2 artifacts.');
    has(result.stdout, `#### ${ARTIFACT}`);
    has(result.stdout, '| individuality | 2 | 1 |  |');
    has(result.stdout, '| asset-hub | 0 | 0 | not checked: no live runtime |');
  });

  it('keeps version-lock violations out of the breaking count', () => {
    const root = tmp('sum-lock-');
    artifact(root, ARTIFACT, {
      'candidate.env': CAPTURED,
      'report.json': report({ breaking: 0, lockViolations: 2, unknown: 0, chains: [chain('individuality', 0, 2)] }),
    });
    const result = run([root], { out: outFile() });
    assert.equal(result.written, written(0, 2, 0));
    has(result.stdout, '**0 breaking, 2 version-lock violations, 0 unknown** across 1 artifact.');
  });

  it('counts an artifact without captured runtimes or a usable summary as one unknown, and says why', () => {
    const cases = [
      ['no candidate.env: the runtimes were not captured', {}],
      ['candidate.env but no report.json: the report step did not finish', { 'candidate.env': CAPTURED }],
      ['report.json has no summary', { 'candidate.env': CAPTURED, 'report.json': { schemaVersion: 1, chains: [] } }],
      // A summary from before the version lock was counted.
      ['report.json has no summary', { 'candidate.env': CAPTURED, 'report.json': report({ breaking: 0, unknown: 0, chains: [] }) }],
      ['report.json has no summary', { 'candidate.env': CAPTURED, 'report.json': '{ not json' }],
    ];
    for (const [why, files] of cases) {
      const root = tmp('sum-unknown-');
      artifact(root, ARTIFACT, files);
      const result = run([root], { out: outFile() });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.written, written(0, 0, 1), why);
      has(result.stdout, why);
    }
  });

  it('counts a run that upgraded no runtime as nothing breaking and nothing unknown', () => {
    const root = tmp('sum-steady-');
    artifact(root, ARTIFACT, {
      'candidate.env': '',
      'report.json': report({ breaking: 0, lockViolations: 0, unknown: 0, chains: [] }),
    });
    const result = run([root, '--expected', '1'], { out: outFile() });
    assert.equal(result.written, written(0, 0, 0));
  });

  it('reports zero for an empty directory or a missing one, and writes no output without GITHUB_OUTPUT', () => {
    const empty = tmp('sum-empty-');
    for (const dir of [empty, path.join(empty, 'missing')]) {
      const result = run([dir], { out: outFile() });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.written, written(0, 0, 0));
      has(result.stdout, 'Found no SDK compatibility check artifacts');
    }
    const unset = run([empty]);
    assert.equal(unset.status, 0, unset.stderr);
    assert.equal(unset.written, null);
  });

  it('counts planned candidates with no artifact directory as unknown, and never a negative count', () => {
    const root = tmp('sum-expected-');
    artifact(root, ARTIFACT, { 'candidate.env': CAPTURED, 'report.json': BREAKING });
    artifact(root, OTHER, { 'candidate.env': CAPTURED });
    const cases = [
      // [planned, unknown, note]. Two directories are present, one of them unknown.
      [4, 3, '2 planned candidates have no SDK compatibility check artifact, so they are unknown.'],
      [3, 2, '1 planned candidate has no SDK compatibility check artifact, so it is unknown.'],
      [2, 1, null],
      [1, 1, null],
    ];
    for (const [planned, unknown, note] of cases) {
      const result = run([root, '--expected', String(planned)], { out: outFile() });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.written, written(1, 0, unknown), `expected ${planned}`);
      if (note) has(result.stdout, note);
      else assert.doesNotMatch(result.stdout, /planned candidate/);
    }
    const none = run([path.join(root, 'missing'), '--expected', '2'], { out: outFile() });
    assert.equal(none.written, written(0, 0, 2));
  });

  it('escapes pipes and newlines in table cells', () => {
    const root = tmp('sum-escape-');
    artifact(root, ARTIFACT, {
      'candidate.env': CAPTURED,
      'report.json': report({ breaking: 0, lockViolations: 0, unknown: 1, chains: [{ ...chain('a|b'), error: 'first\nsecond' }] }),
    });
    const result = run([root]);
    assert.equal(result.status, 0, result.stderr);
    has(result.stdout, '| a\\|b | 0 | 0 | not checked: first second |');
  });

  it('exits 2 on a missing or extra directory argument, an unknown flag, or a bad --expected', () => {
    const root = tmp('sum-args-');
    for (const args of [[], [root, root], [root, '--bogus'], [root, '--expected', '-1'], [root, '--expected', 'x'], [root, '--expected', '1.5']]) {
      assert.equal(run(args).status, 2, args.join(' '));
    }
  });
});
