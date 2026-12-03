import { existsSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { EntityOptions } from '../core/schema.ts';

export const DEFAULT_CHUNK_SIZE_BYTES = 20 * 1024 * 1024;

export type ChunkManifest = {
  kind: 'gitdb-chunks';
  version: 1;
  directory: string;
  chunks: string[];
};

export function isChunkManifest(value: unknown): value is ChunkManifest {
  if (typeof value !== 'object' || value === null) return false;
  const manifest = value as Partial<ChunkManifest>;
  return manifest.kind === 'gitdb-chunks' && manifest.version === 1 &&
    typeof manifest.directory === 'string' && /^[^/\\]+\.chunks-[0-9a-f-]{36}$/.test(manifest.directory) &&
    Array.isArray(manifest.chunks) && manifest.chunks.length > 0 &&
    manifest.chunks.every((chunk) => typeof chunk === 'string' && /^\d+\.part$/.test(chunk));
}

/**
 * Serializes rows as a JSON array with one row per line, so git diffs show one line per changed row.
 * Valid JSON: files written with the previous pretty-printed format are read exactly the same way.
 */
export function serializeEntityRows(rows: unknown[]): string {
  if (rows.length === 0) return '[]\n';
  return `[\n${rows.map((row) => JSON.stringify(row)).join(',\n')}\n]\n`;
}

export async function decodeEntityRows(
  content: string,
  readChunk: (filePath: string) => Promise<Buffer>,
): Promise<unknown[]> {
  let parsed: unknown = JSON.parse(content);
  if (isChunkManifest(parsed)) {
    const buffers: Buffer[] = [];
    for (const chunk of parsed.chunks) {
      buffers.push(await readChunk(`${parsed.directory}/${chunk}`));
    }
    parsed = JSON.parse(Buffer.concat(buffers).toString('utf8'));
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Entity file must contain a JSON array or a chunk manifest');
  }
  return parsed;
}

export class FileManager {
  private readonly entityOptions = new Map<string, EntityOptions>();
  private readonly cachedRows = new Map<string, { signature: string; rows: unknown[] }>();
  private readonly operations = new Map<string, Promise<unknown>>();

  constructor(private readonly basePath: string) {}

  configureEntity(entityName: string, options: EntityOptions = {}): void {
    this.entityOptions.set(entityName, options);
  }

  async migrateLargeFiles(): Promise<boolean> {
    let migrated = false;
    for (const entry of await readdir(this.basePath, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'gitdb.manifest.json') continue;
      const entityName = entry.name.slice(0, -5);
      if (this.entityOptions.get(entityName)?.chunk === false) continue;
      if ((await stat(this.getEntityFilePath(entityName))).size <= DEFAULT_CHUNK_SIZE_BYTES) continue;
      const content: unknown = JSON.parse(await readFile(this.getEntityFilePath(entityName), 'utf8'));
      if (!Array.isArray(content)) continue;
      await this.writeEntityRows(entityName, content);
      migrated = true;
    }
    return migrated;
  }

  /**
   * Rows of the table as an isolated copy: callers may mutate it freely.
   * Costs a deep clone of the whole table; internal code uses {@link readEntityRowsShared} instead.
   */
  async readEntityRows<T>(entityName: string): Promise<T[]> {
    return structuredClone(await this.readEntityRowsShared<T>(entityName));
  }

  /**
   * Rows straight from the cache (parsed once per file signature). The returned array and its rows
   * are shared: they MUST NOT be mutated. Queries only build new arrays/objects from them and clone
   * the rows they hand back to the user.
   */
  readEntityRowsShared<T>(entityName: string): Promise<T[]> {
    return this.withEntityAccess(entityName, () => this.readRows<T>(entityName));
  }

  private async readRows<T>(entityName: string): Promise<T[]> {
    await this.ensureEntityFile(entityName);

    const filePath = this.getEntityFilePath(entityName);
    const signature = await this.fileSignature(filePath);
    const cached = this.cachedRows.get(entityName);
    if (cached?.signature === signature) {
      return cached.rows as T[];
    }
    this.cachedRows.delete(entityName);
    const content = await readFile(filePath, 'utf8');
    const rows = await decodeEntityRows(content, (chunk) => readFile(path.join(this.basePath, chunk)));
    this.cachedRows.set(entityName, { signature, rows });
    return rows as T[];
  }

  writeEntityRows<T>(entityName: string, rows: T[]): Promise<void> {
    return this.withEntityAccess(entityName, () => this.writeRows(entityName, rows));
  }

  private async writeRows<T>(entityName: string, rows: T[]): Promise<void> {
    const filePath = this.getEntityFilePath(entityName);
    const content = Buffer.from(serializeEntityRows(rows), 'utf8');
    // only peeks at the first bytes: the previous table is never parsed just to know if it was chunked
    const previous = await this.readPreviousManifest(filePath);
    const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
    let directory: string | undefined;
    try {
      if (content.length > DEFAULT_CHUNK_SIZE_BYTES && this.entityOptions.get(entityName)?.chunk !== false) {
        directory = `${entityName}.chunks-${randomUUID()}`;
        await mkdir(path.join(this.basePath, directory));
        const chunks: string[] = [];
        for (let offset = 0; offset < content.length; offset += DEFAULT_CHUNK_SIZE_BYTES) {
          const chunk = `${String(chunks.length).padStart(6, '0')}.part`;
          await writeFile(path.join(this.basePath, directory, chunk), content.subarray(offset, offset + DEFAULT_CHUNK_SIZE_BYTES));
          chunks.push(chunk);
        }
        const manifest: ChunkManifest = { kind: 'gitdb-chunks', version: 1, directory, chunks };
        await writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      } else {
        await writeFile(temporaryPath, content);
      }
      await rename(temporaryPath, filePath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      if (directory) await rm(path.join(this.basePath, directory), { recursive: true, force: true });
      throw error;
    }
    await this.refreshCacheAfterWrite(entityName, filePath, rows);
    if (previous) {
      await rm(path.join(this.basePath, previous.directory), { recursive: true, force: true });
    }
  }

  /**
   * Keeps the cache warm after a write so the next read does not re-parse the file. Rows that are the
   * same object as in the previous cache are reused; any other row (new or modified, possibly still
   * referenced by the caller) is cloned so the cache never aliases objects the caller can mutate.
   * Without a previous cache there is nothing to reuse, so it is just invalidated.
   */
  private async refreshCacheAfterWrite(entityName: string, filePath: string, rows: unknown[]): Promise<void> {
    const previous = this.cachedRows.get(entityName);
    this.cachedRows.delete(entityName);
    if (!previous) return;
    try {
      const known = new Set<unknown>(previous.rows);
      const next = rows.map((row) => (known.has(row) ? row : structuredClone(row)));
      this.cachedRows.set(entityName, { signature: await this.fileSignature(filePath), rows: next });
    } catch {
      this.cachedRows.delete(entityName);
    }
  }

  /** Returns the chunk manifest of the current table file, or null when it is a plain table / missing. */
  private async readPreviousManifest(filePath: string): Promise<ChunkManifest | null> {
    let handle;
    try {
      handle = await open(filePath, 'r');
    } catch {
      return null;
    }
    try {
      const head = Buffer.alloc(64);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const first = head.subarray(0, bytesRead).toString('utf8').trimStart()[0];
      // a table is an array `[`, a manifest an object `{`
      if (first !== '{') return null;
      const parsed: unknown = JSON.parse(await handle.readFile('utf8'));
      return isChunkManifest(parsed) ? parsed : null;
    } catch {
      return null;
    } finally {
      await handle.close();
    }
  }

  private async fileSignature(filePath: string): Promise<string> {
    const info = await stat(filePath);
    return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  }

  private async withEntityAccess<T>(entityName: string, operation: () => Promise<T>): Promise<T> {
    const pending = this.operations.get(entityName) ?? Promise.resolve();
    const current = pending.then(operation, operation);
    this.operations.set(entityName, current);
    try {
      return await current;
    } finally {
      if (this.operations.get(entityName) === current) this.operations.delete(entityName);
    }
  }

  private async ensureEntityFile(entityName: string): Promise<void> {
    const filePath = this.getEntityFilePath(entityName);

    if (existsSync(filePath)) {
      return;
    }

    await writeFile(filePath, '[]\n', 'utf8');
  }

  private getEntityFilePath(entityName: string): string {
    return path.join(this.basePath, `${entityName}.json`);
  }
}
