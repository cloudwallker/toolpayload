import { parseArgs } from 'node:util';
import { basename } from 'node:path';
import { analyzeResult } from './analyze.js';
import { parseConfig } from './config.js';
import { VERSION, compareCases, createBaseline, parseBaseline } from './compare.js';
import { MAX_FILE_BYTES, readJsonFile, writeArtifact } from './io.js';
import { renderReport } from './report.js';
import type { Report, Config } from './types.js';

interface Output { stdout: (text: string) => void; stderr: (text: string) => void }
type Format = 'text' | 'json' | 'jsonl' | 'summary' | 'hotspots' | 'html';
const HELP = `ToolPayload 0.1.0 — offline MCP result budgets

Usage:
  toolpayload analyze FILE [--max-bytes N] [--format text|json|jsonl|summary|hotspots|html] [--depth N] [--out FILE]
  toolpayload snapshot --config FILE --out FILE [--force]
  toolpayload check --config FILE --baseline FILE [--format text|json|jsonl|summary|hotspots|html] [--depth N] [--out FILE]

Options:
  --help       Show help
  --version    Show version
  --format     Output format (default: text)
  --depth N    Expand hotspots up to N levels (1–100, default: 1)
  --case ID    Select a config or baseline case (repeatable, check only)
  --out        Write a complete report to a file instead of stdout
  --force      Explicitly replace an existing baseline (snapshot only)

Exit codes: 0 success, 1 budget/tool-error/case-set failure, 2 input or operation error.
All inputs are local JSON files, at most 10 MiB. No network or model calls.
Result bytes are normalized JSON bytes, not wire bytes or model billing tokens.
`;

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Unexpected operation failure.';
  return JSON.stringify(message).slice(1, -1).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

async function measure(config: Config) {
  const cases = [];
  // Sequential by design: bound peak memory across large fixture collections.
  for (const item of config.cases) {
    try {
      cases.push({ id: item.id, analysis: analyzeResult(await readJsonFile(item.file)), budget: item.budget });
    } catch (error) {
      throw new Error(`Case ${JSON.stringify(item.id)}: ${error instanceof Error ? error.message : 'Cannot analyze input.'}`);
    }
  }
  return cases;
}

export async function run(args: string[], output: Output = {
  stdout: text => { process.stdout.write(text); },
  stderr: text => { process.stderr.write(text); },
}): Promise<0 | 1 | 2> {
  try {
    if (!args.length || (args.length === 1 && args[0] === '--help')) { output.stdout(HELP); return 0; }
    if (args.length === 1 && args[0] === '--version') { output.stdout('0.1.0\n'); return 0; }
    const command = args[0];
    if (command !== 'analyze' && command !== 'snapshot' && command !== 'check') throw new Error('Unknown command. Use --help.');
    const options: Record<string, { type: 'boolean' | 'string'; multiple?: boolean }> = { help: { type: 'boolean' }, out: { type: 'string' } };
    if (command === 'analyze') options['max-bytes'] = { type: 'string' };
    if (command !== 'snapshot') {
      options.format = { type: 'string' };
      options.depth = { type: 'string' };
    }
    if (command !== 'analyze') options.config = { type: 'string' };
    if (command === 'snapshot') options.force = { type: 'boolean' };
    if (command === 'check') {
      options.baseline = { type: 'string' };
      options.case = { type: 'string', multiple: true };
    }
    const parsed = parseArgs({ args: args.slice(1), options, allowPositionals: true, strict: true });
    if (parsed.values.help) { output.stdout(HELP); return 0; }
    const stringOption = (key: string, required = false): string | undefined => {
      const value = parsed.values[key];
      if (value === undefined && !required) return undefined;
      if (typeof value !== 'string' || !value.trim()) throw new Error(`--${key} requires a non-empty value.`);
      return value;
    };
    const out = stringOption('out', command === 'snapshot');
    const formatValue = stringOption('format') ?? 'text';
    if (!['text', 'json', 'jsonl', 'summary', 'hotspots', 'html'].includes(formatValue)) throw new Error('--format must be text, json, jsonl, summary, hotspots, or html.');
    const format = formatValue as Format;
    const depth = stringOption('depth');
    if (depth !== undefined) {
      if (format !== 'hotspots') throw new Error('--depth requires --format hotspots.');
      if (!/^(?:[1-9]\d?|100)$/.test(depth)) throw new Error('--depth must be an integer from 1 to 100.');
    }
    const protectedPaths: string[] = [];
    let report: Report;
    let overrun: string | undefined;
    if (command === 'analyze') {
      if (parsed.positionals.length !== 1) throw new Error('analyze requires exactly one input file.');
      const input = parsed.positionals[0]!;
      protectedPaths.push(input);
      const limit = stringOption('max-bytes');
      if (limit !== undefined && (!/^(0|[1-9]\d*)$/.test(limit) || !Number.isSafeInteger(Number(limit)))) {
        throw new Error('--max-bytes requires a non-negative safe integer.');
      }
      const analysis = analyzeResult(await readJsonFile(input));
      const over = limit !== undefined && analysis.resultBytes > Number(limit);
      if (over) overrun = 'Result size ' + analysis.resultBytes + ' exceeds ' + limit + ' bytes.\n';
      const status = over ? 'fail' : 'analyzed';
      report = { ...VERSION, command: 'analyze', status, cases: [{
        id: basename(input), status, current: analysis, baseline: null,
        budget: null, deltaBytes: null, growthPercent: null, findings: over ? ['absolute-budget'] : [],
      }] };
    } else {
      if (parsed.positionals.length) throw new Error('This command accepts options only. Use --help.');
      const configPath = stringOption('config', true)!;
      const config = parseConfig(await readJsonFile(configPath), configPath);
      protectedPaths.push(configPath, ...config.cases.map(item => item.file));
      // Validate baseline before any expensive fixture analysis.
      const baselinePath = command === 'check' ? stringOption('baseline', true)! : undefined;
      const baseline = baselinePath ? parseBaseline(await readJsonFile(baselinePath)) : undefined;
      if (baselinePath) protectedPaths.push(baselinePath);
      const selected = new Set((parsed.values.case ?? []) as string[]);
      const available = new Set([...config.cases, ...(baseline?.cases ?? [])].map(item => item.id));
      for (const id of selected) {
        if (!id.trim()) throw new Error('--case requires a non-empty value.');
        if (!available.has(id)) throw new Error('Unknown case ID.');
      }
      const currentCases = config.cases.filter(item => !selected.size || selected.has(item.id));
      const baselineCases = baseline?.cases.filter(item => !selected.size || selected.has(item.id));
      const measured = await measure({ ...config, cases: currentCases });
      if (command === 'snapshot') {
        const snapshot = createBaseline(measured.map(({ id, analysis }) => ({ id, analysis })));
        const text = `${JSON.stringify(snapshot, null, 2)}\n`;
        if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) {
          throw new Error('Baseline would exceed 10 MiB. Split the fixture collection into smaller configurations.');
        }
        await writeArtifact(out!, text, { overwrite: parsed.values.force === true, protectedPaths });
        output.stdout(`Saved baseline for ${snapshot.cases.length} case(s).\n`);
        return 0;
      }
      report = compareCases(measured, { ...baseline!, cases: baselineCases! });
    }
    const rendered = renderReport(report, format, Number(depth ?? '1'));
    if (out) await writeArtifact(out, rendered, { overwrite: true, protectedPaths });
    else if (rendered.length) output.stdout(rendered.endsWith('\n') ? rendered : `${rendered}\n`);
    if (overrun) output.stderr(overrun);
    return report.status === 'fail' ? 1 : 0;
  } catch (error) {
    output.stderr(`toolpayload: ${safeError(error)}\n`);
    return 2;
  }
}
