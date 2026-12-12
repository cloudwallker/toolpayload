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
    }
    assert.equal(check('absent').status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
