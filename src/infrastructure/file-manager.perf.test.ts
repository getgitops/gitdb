import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CHUNK_SIZE_BYTES, FileManager, serializeEntityRows, type ChunkManifest } from './file-manager.ts';

describe('FileManager storage format and cache', () => {
  let basePath: string;
  let manager: FileManager;
  const file = () => path.join(basePath, 'items.json');

  beforeEach(async () => {
    basePath = await mkdtemp(path.join(tmpdir(), 'gitdb-perf-'));
    manager = new FileManager(basePath);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(basePath, { recursive: true, force: true });
  });

  it('writes one row per line as valid JSON', async () => {
    const rows = [{ id: 1, nested: { a: [1, 2] } }, { id: 2, nested: { a: [] } }];
    await manager.writeEntityRows('items', rows);
    const content = await readFile(file(), 'utf8');
    expect(content).toBe('[\n{"id":1,"nested":{"a":[1,2]}},\n{"id":2,"nested":{"a":[]}}\n]\n');
    expect(JSON.parse(content)).toEqual(rows);
    expect(serializeEntityRows([])).toBe('[]\n');
  });

  it('reads the legacy pretty-printed format and rewrites it in the new one on write', async () => {
    const rows = [{ id: 1, tags: ['a'] }, { id: 2, tags: [] }];
    await writeFile(file(), `${JSON.stringify(rows, null, 2)}\n`);
    expect(await manager.readEntityRows('items')).toEqual(rows);
    await manager.writeEntityRows('items', [...rows, { id: 3, tags: [] }]);
    expect(await readFile(file(), 'utf8')).toBe(serializeEntityRows([...rows, { id: 3, tags: [] }]));
    expect(await manager.readEntityRows('items')).toHaveLength(3);
  });

  it('reads legacy chunked files (pretty JSON split by bytes) and replaces them on write', async () => {
    const rows = [{ id: 1, value: '€'.repeat(1000) }, { id: 2, value: 'b' }];
    const pretty = Buffer.from(`${JSON.stringify(rows, null, 2)}\n`);
    const directory = 'items.chunks-00000000-0000-4000-8000-000000000000';
    await mkdir(path.join(basePath, directory));
    const chunks: string[] = [];
    // tiny parts, cutting in the middle of multi-byte characters like the old writer did
    for (let offset = 0; offset < pretty.length; offset += 1001) {
      const chunk = `${String(chunks.length).padStart(6, '0')}.part`;
      await writeFile(path.join(basePath, directory, chunk), pretty.subarray(offset, offset + 1001));
      chunks.push(chunk);
    }
    const manifest: ChunkManifest = { kind: 'gitdb-chunks', version: 1, directory, chunks };
    await writeFile(file(), `${JSON.stringify(manifest, null, 2)}\n`);

    expect(await manager.readEntityRows('items')).toEqual(rows);
    await manager.writeEntityRows('items', rows.slice(1));
    expect(await readdir(basePath)).toEqual(['items.json']);
    expect(await readFile(file(), 'utf8')).toBe(serializeEntityRows(rows.slice(1)));
  });

  it('does not parse the previous file on write', async () => {
    const big = Array.from({ length: 200 }, (_, id) => ({ id, value: 'x'.repeat(20_000) }));
    await writeFile(file(), serializeEntityRows(big));
    const parse = vi.spyOn(JSON, 'parse');
    await manager.writeEntityRows('items', [{ id: 1 }]);
    expect(parse).not.toHaveBeenCalled();
  });

  it('still removes the previous chunks directory when the previous file was a manifest', async () => {
    const rows = [{ value: 'a'.repeat(DEFAULT_CHUNK_SIZE_BYTES + 10) }];
    await manager.writeEntityRows('items', rows);
    expect((await readdir(basePath)).filter((name) => name.includes('.chunks-'))).toHaveLength(1);
    await manager.writeEntityRows('items', [{ value: 'small' }]);
    expect(await readdir(basePath)).toEqual(['items.json']);
  });

  it('parses a table once and serves later reads from the cache (also for small tables)', async () => {
    await manager.writeEntityRows('items', [{ id: 1 }]);
    await manager.readEntityRowsShared('items');
    const parse = vi.spyOn(JSON, 'parse');
    const first = await manager.readEntityRowsShared('items');
    const second = await manager.readEntityRowsShared('items');
    expect(first).toBe(second);
    expect(parse).not.toHaveBeenCalled();
  });

  it('keeps untouched rows by reference after a write and never aliases caller-owned rows', async () => {
    const original = [{ id: 1, data: { n: 1 } }, { id: 2, data: { n: 2 } }];
    await manager.writeEntityRows('items', original);
    const shared = await manager.readEntityRowsShared<{ id: number; data: { n: number } }>('items');
    const inserted = { id: 3, data: { n: 3 } };
    await manager.writeEntityRows('items', [...shared, inserted]);
    const after = await manager.readEntityRowsShared<{ id: number; data: { n: number } }>('items');
    expect(after[0]).toBe(shared[0]);
    expect(after[2]).not.toBe(inserted);
    inserted.data.n = 99;
    expect((await manager.readEntityRowsShared<{ id: number; data: { n: number } }>('items'))[2].data.n).toBe(3);
  });

  it('invalidates the cache when the file changes externally (sync/pull)', async () => {
    await manager.writeEntityRows('items', [{ id: 1 }]);
    expect(await manager.readEntityRowsShared('items')).toEqual([{ id: 1 }]);
    // e.g. a git pull replacing the file with different content of the same size
    await writeFile(file(), serializeEntityRows([{ id: 2 }]));
    const future = new Date(Date.now() + 5_000);
    await utimes(file(), future, future);
    expect(await manager.readEntityRowsShared('items')).toEqual([{ id: 2 }]);
  });

  it('readEntityRows still returns an isolated copy', async () => {
    await manager.writeEntityRows('items', [{ id: 1, data: { n: 1 } }]);
    const copy = await manager.readEntityRows<{ id: number; data: { n: number } }>('items');
    copy[0].data.n = 5;
    copy.push({ id: 9, data: { n: 0 } });
    expect(await manager.readEntityRows('items')).toEqual([{ id: 1, data: { n: 1 } }]);
  });
});
