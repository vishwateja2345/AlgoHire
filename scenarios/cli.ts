import { writeFileSync } from 'node:fs';
import { Stack } from './lib/http';
import { formatReport, runScenario, SCALE_NAMES } from './lib/runner';
import type { ScenarioReport } from './lib/runner';
import { SCENARIOS } from './scenarios';

/**
 * Scenario runner.
 *   scenario list
 *   scenario run <id...|all> [--seed 42] [--scale tiny|small|medium|large|full|<n>] [--base URL] [--json file] [--keep-going]
 *   scenario invariants <examId>
 * Every run provisions its own exam (isolated namespace), injects the scenario's faults, and finishes by
 * checking every platform invariant plus simulator ground truth. Same seed => same data and same faults.
 */
function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i++;
      } else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

async function main(): Promise<number> {
  const { pos, flags } = parse(process.argv.slice(2));
  const cmd = pos[0] ?? 'list';
  const base = String(flags.base ?? process.env.BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');

  if (cmd === 'list') {
    console.log('id  level        invariants  title');
    for (const s of SCENARIOS) console.log(`${String(s.id).padStart(2)}  ${s.level.padEnd(11)}  ${s.invariants.join(',').padEnd(10)}  ${s.title}`);
    console.log(`\nscales: ${SCALE_NAMES.join(' | ')} | <number of candidates>`);
    return 0;
  }

  const stack = new Stack(base);
  await stack.connect();

  if (cmd === 'invariants') {
    const examId = pos[1];
    if (!examId) throw new Error('usage: invariants <examId>');
    const inv = await stack.invariants(examId);
    console.log(JSON.stringify(inv, null, 2));
    return inv.ok ? 0 : 1;
  }

  if (cmd === 'run') {
    const ids = pos.slice(1);
    if (ids.length === 0) throw new Error('usage: run <id...|all>');
    const selected = ids.includes('all') ? SCENARIOS : SCENARIOS.filter((s) => ids.includes(String(s.id)));
    if (selected.length === 0) throw new Error(`no such scenario: ${ids.join(' ')} (try: list)`);
    const seed = String(flags.seed ?? '1');
    const scale = String(flags.scale ?? 'small');
    const reports: ScenarioReport[] = [];
    for (const sc of selected) {
      const r = await runScenario(stack, sc, { seed, scale, quiet: Boolean(flags.quiet) });
      reports.push(r);
      console.log(formatReport(r));
      if (!r.ok && !flags['keep-going'] && selected.length > 1 && !flags.continue) {
        // keep going by default: one failing scenario must not hide the others
      }
    }
    const failed = reports.filter((r) => !r.ok);
    console.log(`\n${reports.length - failed.length}/${reports.length} scenarios passed (seed ${seed}, scale ${scale})`);
    if (flags.json) writeFileSync(String(flags.json), JSON.stringify({ base, seed, scale, reports }, null, 2));
    return failed.length === 0 ? 0 : 1;
  }

  throw new Error(`unknown command ${cmd}`);
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  },
);
