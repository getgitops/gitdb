import { afterEach, describe, expect, it, vi } from 'vitest';
import { diffEntityRows } from './audit.ts';

describe('diffEntityRows with unchanged rows', () => {
  afterEach(() => vi.restoreAllMocks());

  it('does not serialize rows that are the same object in both versions', () => {
    const shared = Array.from({ length: 100 }, (_, id) => ({ id, nested: { value: id } }));
    const changed = { id: 50, nested: { value: 'new' } };
    const after = shared.map((row) => (row.id === 50 ? changed : row));
    const stringify = vi.spyOn(JSON, 'stringify');
    const changes = diffEntityRows(shared, after);
    // 1 candidate row: before + after + the changed field on each side, never one pass per row
    expect(stringify.mock.calls.length).toBeLessThanOrEqual(6);
    expect(changes).toEqual([
      { type: 'modified', before: shared[50], after: changed, changedFields: ['nested'] },
    ]);
  });

  it('reports no changes for identical references and detects added/removed rows', () => {
    const rows = [{ id: 1 }, { id: 2 }];
    expect(diffEntityRows(rows, rows)).toEqual([]);
    expect(diffEntityRows(rows, [rows[0], { id: 3 }])).toEqual([
      { type: 'added', row: { id: 3 } },
      { type: 'removed', row: { id: 2 } },
    ]);
  });
});
