import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GitRepository } from '../src/infrastructure/git-repository.ts';
import { FileManager } from '../src/infrastructure/file-manager.ts';
import { GitDB } from '../src/core/gitdb.ts';
import { defineRelations, entity, eq, integer, json, text } from '../src/index.ts';

describe('GitDB read cache isolation', () => {
  let basePath: string;
  let fileManager: FileManager;
  let db: GitDB;
  const items = entity('items', { id: integer().primaryKey(), name: text(), meta: json() });
  const notes = entity('notes', { id: integer().primaryKey(), itemId: integer(), meta: json() });

  beforeEach(async () => {
    basePath = await mkdtemp(path.join(tmpdir(), 'gitdb-cache-e2e-'));
    fileManager = new FileManager(basePath);
    const repository = { queueBackgroundCommit() {}, async shutdown() {} } as unknown as GitRepository;
    db = new GitDB(repository, fileManager);
    await db.insert(items).values([
      { id: 1, name: 'a', meta: { tags: ['x'] } },
      { id: 2, name: 'b', meta: { tags: ['y'] } },
    ]);
  });

  afterEach(async () => {
    await rm(basePath, { recursive: true, force: true });
  });

  it('does not let mutations of select results leak into later reads', async () => {
    const first = (await db.select().from(items)).rows;
    (first[0].meta as { tags: string[] }).tags.push('mutated');
    first[0].name = 'mutated';
    first.pop();
    const second = (await db.select().from(items)).rows;
    expect(second).toEqual([
      { id: 1, name: 'a', meta: { tags: ['x'] } },
      { id: 2, name: 'b', meta: { tags: ['y'] } },
    ]);
    const filtered = (await db.select().from(items).where(eq('id', 2))).rows;
    (filtered[0].meta as { tags: string[] }).tags.length = 0;
    expect((await db.select().from(items).where(eq('id', 2))).rows[0].meta).toEqual({ tags: ['y'] });
  });

  it('does not leak mutations of included relations or returning rows', async () => {
    await db.insert(notes).values({ id: 1, itemId: 1, meta: { k: 1 } });
    const relations = defineRelations();
    relations.for(notes, ({ one }) => ({
      item: one(items, { fields: ['itemId'], references: ['id'] }),
    }));
    const rows = (await db.with(relations, ['item']).select().from(notes)).rows;
    ((rows[0].item as { meta: { tags: string[] } }).meta.tags).push('mutated');
    expect((await db.select().from(items).where(eq('id', 1))).rows[0].meta).toEqual({ tags: ['x'] });

    const updated = await db.update(items).set({ name: 'c' }).where(eq('id', 1)).returning();
    (updated.rows[0].meta as { tags: string[] }).tags.push('mutated');
    const deleted = await db.delete(items).where(eq('id', 2)).returning();
    (deleted.rows[0].meta as { tags: string[] }).tags.push('mutated');
    expect((await db.select().from(items)).rows).toEqual([{ id: 1, name: 'c', meta: { tags: ['x'] } }]);
  });

  it('update keeps the reference of untouched rows and reads reflect the write', async () => {
    const before = await fileManager.readEntityRowsShared<{ id: number; name: string }>('items');
    await db.update(items).set({ name: 'z' }).where(eq('id', 1));
    const after = await fileManager.readEntityRowsShared<{ id: number; name: string }>('items');
    expect(after[1]).toBe(before[1]);
    expect(after[0]).not.toBe(before[0]);
    expect(after[0].name).toBe('z');
    expect((await db.select().from(items).where(eq('id', 1))).rows[0].name).toBe('z');
  });
});
