import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = (...args) => spawnSync(process.execPath, ['dist/cli.js', ...args], { cwd: root, encoding: 'utf8' });

test('drill into nested growth without counting both a container and its children', t => {
  const dir = mkdtempSync(join(tmpdir(), 'toolpayload-depth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const baseline = join(dir, 'baseline.json');
  const report = join(dir, 'report.json');
  const write = data => writeFileSync(join(dir, 'sample.json'), JSON.stringify({ structuredContent: data }));
  writeFileSync(config, JSON.stringify({
    schemaVersion: 1, budget: { maxGrowthPercent: 0 }, cases: [{ id: 'batch', file: 'sample.json' }],
  }));
  write({ rows: [{ 'a/b~': 'x' }], removed: { old: false }, changed: ['x'], empty: {} });
  const snapshot = cli('snapshot', '--config', config, '--out', baseline);
  assert.equal(snapshot.status, 0, snapshot.stderr);
  const expanded = 'private sample value';
  write({ rows: [{ 'a/b~': expanded }], added: [true], changed: { '0': 123 }, empty: {} });
  const args = ['check', '--config', config, '--baseline', baseline, '--format', 'hotspots'];
  const result = cli(...args, '--depth', '4', '--out', report);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  const raw = readFileSync(report, 'utf8');
  assert.ok(!raw.includes(expanded));
  const row = JSON.parse(raw).cases[0];
  assert.deepEqual(row.findings, ['growth-budget']);
  assert.deepEqual(row.fields.map(f => f.path), [
    '/structuredContent/rows/0/a~1b~0', '/structuredContent/added/0',
    '/structuredContent/changed', '/structuredContent/empty', '/structuredContent/removed/old',
  ]);
  assert.equal(row.fields[0].deltaBytes, Buffer.byteLength(expanded) - 1);
  assert.equal(row.fields[1].baselineBytes, null);
  assert.equal(row.fields[4].currentBytes, null);
  assert.equal(row.fields[4].deltaBytes, -5);
});

test('depth defaults to one and partial reports preserve missing measurements', () => {
  const args = ['analyze', 'examples/baseline-search.json', '--format', 'hotspots'];
  const original = cli(...args);
  const shallow = cli(...args, '--depth', '1');
  assert.equal(shallow.status, 0, shallow.stderr);
  assert.equal(shallow.stdout, original.stdout);
  const nested = cli(...args, '--depth', '2');
  assert.equal(nested.status, 0, nested.stderr);
  const fields = JSON.parse(nested.stdout).cases[0].fields;
  assert.ok(fields.some(f => f.path === '/content/0'));
  assert.ok(fields.every(f => f.deltaBytes === null && f.baselineBytes === null));
  assert.deepEqual(fields.map(f => f.currentBytes), fields.map(f => f.currentBytes).sort((a, b) => b - a));
});

test('invalid depth and incompatible formats are rejected before reading inputs', () => {
  for (const depth of ['0', '101', '1.2', '2e1']) {
    const result = cli('analyze', 'absent.json', '--format', 'hotspots', '--depth', depth);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--depth.*1.*100/);
  }
  const result = cli('analyze', 'absent.json', '--format', 'html', '--depth', '2');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--depth.*hotspots/);
});
