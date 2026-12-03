/**
 * Benchmark de lectura/escritura sobre una tabla grande (~100 MB, 2000 filas con JSON anidado).
 * Uso: npm run bench   (o: npx vite-node scripts/bench.ts)
 * Variables: BENCH_ROWS (2000), BENCH_ROW_KB (50), BENCH_ITERATIONS (3)
 * No hace commits a git: los temporizadores de commit se configuran con valores enormes.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitDb } from '../src/core/gitdb.ts';
import { entity, integer, json, text } from '../src/core/schema.ts';
import { eq } from '../src/queries/where-operators.ts';

const exec = promisify(execFile);
const ROWS = Number(process.env.BENCH_ROWS ?? 2000);
const ROW_KB = Number(process.env.BENCH_ROW_KB ?? 50);
const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 3);

function makeRow(id: number) {
  const items = [];
  const target = ROW_KB * 1024;
  let size = 0;
  for (let i = 0; size < target; i++) {
    const item = { key: `k-${id}-${i}`, value: `valor ${i} `.repeat(6), tags: ['a', 'b', 'c'], n: i * 1.5, nested: { ok: true, deep: { x: i } } };
    size += JSON.stringify(item).length + 1;
    items.push(item);
  }
  return { id, name: `fila-${id}`, payload: { items } };
}

const items = entity('bench', { id: integer().primaryKey(), name: text(), payload: json() });

const root = await mkdtemp(path.join(tmpdir(), 'gitdb-bench-'));
const remote = path.join(root, 'remote.git');
const dataPath = path.join(root, 'data');
await exec('git', ['init', '--bare', remote]);
await exec('git', ['clone', remote, dataPath]);
await exec('git', ['config', 'user.name', 'bench'], { cwd: dataPath });
await exec('git', ['config', 'user.email', 'bench@example.com'], { cwd: dataPath });

// tabla sintetica: una fila por linea (JSON valido, legible por cualquier version)
const lines: string[] = [];
for (let i = 1; i <= ROWS; i++) lines.push(JSON.stringify(makeRow(i)));
const raw = `[\n${lines.join(',\n')}\n]\n`;
console.log(`Tabla sintetica: ${ROWS} filas, ${(raw.length / 1024 / 1024).toFixed(1)} MB`);
await writeFile(path.join(dataPath, 'bench.json'), raw);

const db = gitDb(remote, {
  dataPath, authToken: '', syncPollSeconds: 0,
  immediateCommitDelayMs: 3_600_000, autoCommitIntervalMs: 3_600_000,
});
await db.ready();

const histogram = monitorEventLoopDelay({ resolution: 1 });
histogram.enable();
await new Promise((resolve) => setTimeout(resolve, 50));
const results: { op: string; medianMs: number; maxMs: number; maxLoopBlockMs: number }[] = [];

async function measure(op: string, fn: (iteration: number) => Promise<unknown>, iterations = ITERATIONS) {
  const times: number[] = [];
  let maxBlock = 0;
  for (let i = 0; i < iterations; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    histogram.reset();
    const start = performance.now();
    await fn(i);
    times.push(performance.now() - start);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // el histograma mide el retraso respecto al intervalo de 1 ms
    maxBlock = Math.max(maxBlock, histogram.max / 1e6);
  }
  times.sort((a, b) => a - b);
  results.push({ op, medianMs: times[Math.floor(times.length / 2)], maxMs: times[times.length - 1], maxLoopBlockMs: maxBlock });
}

await measure('select todas (1a lectura, fria)', () => db.select().from(items), 1);
await measure('select where id', () => db.select().from(items).where(eq('id', 1000)));
await measure('select todas las filas', () => db.select().from(items));
await measure('insert 1 fila', (i) => db.insert(items).values(makeRow(ROWS + 1 + i)));
await measure('update 1 fila', (i) => db.update(items).set({ name: `editada-${i}` }).where(eq('id', 500 + i)));

console.log('\n| Operacion | mediana (ms) | max (ms) | bloqueo max event loop (ms) |');
console.log('|---|---|---|---|');
for (const r of results) {
  console.log(`| ${r.op} | ${r.medianMs.toFixed(0)} | ${r.maxMs.toFixed(0)} | ${r.maxLoopBlockMs.toFixed(0)} |`);
}

await rm(root, { recursive: true, force: true });
process.exit(0);
