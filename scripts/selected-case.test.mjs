import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = (...args) => spawnSync(process.execPath, ['dist/cli.js', ...args], { cwd: root, encoding: 'utf8' });

test('selected cases preserve absent and new baseline findings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toolpayload-case-'));
  try {
    const baseline = join(dir, 'baseline.json');
    assert.equal(cli('snapshot', '--config', 'examples/baseline-config.json', '--out', baseline).status, 0);
    const config = join(dir, 'cases.json');
    writeFileSync(config, JSON.stringify({ schemaVersion: 1, cases: [{ id: 'new-id', file: 'fixture.json' }] }));
    writeFileSync(join(dir, 'fixture.json'), JSON.stringify({ content: [] }));
    const check = id => cli('check', '--config', config, '--baseline', baseline, '--case', id, '--format', 'json');
    for (const [id, reason] of [['search', 'missing-case'], ['new-id', 'new-case']]) {
      const r = check(id);
      assert.equal(r.status, 1, r.stderr);
      const cases = JSON.parse(r.stdout).cases;
      assert.equal(cases.length, 1);
      assert.ok(cases[0].findings.includes(reason));
      const summary = cli('check', '--config', config, '--baseline', baseline, '--case', id, '--format', 'summary');
      assert.equal(summary.status, r.status);
      const [row] = JSON.parse(summary.stdout).cases;
      assert.deepEqual(row.findings, cases[0].findings);
      assert.equal(row.currentBytes, cases[0].current?.resultBytes ?? null);
      assert.equal(row.baselineBytes, cases[0].baseline?.resultBytes ?? null);
      assert.equal(row.deltaBytes, cases[0].deltaBytes);
      assert.ok(!('current' in row) && !('baseline' in row));
    }
    assert.equal(check('absent').status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('summary retains the analysis budget failure without a field tree', () => {
  const result = cli('analyze', 'examples/current-search.json', '--max-bytes', '1', '--format', 'summary');
  assert.equal(result.status, 1, result.stderr);
  const [row] = JSON.parse(result.stdout).cases;
  assert.ok(row.currentBytes > 1);
  assert.equal(row.baselineBytes, null);
  assert.equal(row.status, 'fail');
  assert.ok(!('fields' in row));
});

test('hotspots attributes size changes at one level and omits original values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toolpayload-hotspots-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const config = join(dir, 'config.json');
    const sample = join(dir, 'sample.json');
    writeFileSync(config, JSON.stringify({ schemaVersion: 1, cases: [{ id: 'sizing', file: 'sample.json' }] }));
    writeFileSync(sample, JSON.stringify({ content: [], isError: false }));
    assert.equal(cli('snapshot', '--config', config, '--out', baseline).status, 0);
    writeFileSync(sample, JSON.stringify({ content: [{ type: 'text', text: 'larger synthetic value' }] }));
    const result = cli('check', '--config', config, '--baseline', baseline, '--format', 'hotspots');
    const [row] = JSON.parse(result.stdout).cases;
    assert.deepEqual(row.fields.map(f => f.path), ['/content', '/isError']);
    assert.ok(row.fields[0].deltaBytes > 0);
    assert.equal(row.fields[1].currentBytes, null);
    assert.equal(row.fields[1].deltaBytes, -5);
    assert.ok(!result.stdout.includes('larger synthetic value'));
    const one = cli('analyze', sample, '--format', 'hotspots', '--max-bytes', '1');
    assert.equal(one.status, 1);
    assert.equal(JSON.parse(one.stdout).cases[0].fields[0].deltaBytes, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
