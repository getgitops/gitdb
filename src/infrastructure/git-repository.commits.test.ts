import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitRepository } from './git-repository.ts';
import { GitDbLogger } from './logger.ts';

const exec = promisify(execFile);

describe('GitRepository commit scheduling', () => {
  let root: string;
  let dataPath: string;
  let repository: GitRepository;
  let logs: string[];
  let infoLogs: string[];

  const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd });

  async function create(autoCommitIntervalMs = 60_000) {
    logs = [];
    infoLogs = [];
    const sink = (message: string) => void logs.push(message);
    const info = (message: string) => void (logs.push(message), infoLogs.push(message));
    repository = new GitRepository({
      dataPath, repositoryUrl: path.join(root, 'remote.git'), branch: '', authToken: '', authUsername: 'x-access-token',
      autoCommitIntervalMs, immediateCommitDelayMs: 3_600_000,
      syncMode: 'poll', syncPollSeconds: 0, gitUserName: 'test', gitUserEmail: 'test@example.com',
      logger: new GitDbLogger({ debug: sink, info, warn: info, error: info }),
    });
    await repository.initialize();
    // the manifest written by initialize is pending work: commit it so each test starts clean
    await repository.commitNow('init');
    logs.length = 0;
    infoLogs.length = 0;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'gitdb-commits-'));
    dataPath = path.join(root, 'data');
    await git(root, 'init', '--bare', path.join(root, 'remote.git'));
    await git(root, 'clone', path.join(root, 'remote.git'), dataPath);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await repository?.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  it('coalesces commitNow calls queued behind a running commit into a single commit', async () => {
    await create();
    type Internals = { runGit: (args: string[], ...rest: unknown[]) => Promise<number> };
    const internals = repository as unknown as Internals;
    const original = internals.runGit.bind(repository);
    const calls: string[] = [];
    let releaseFirstCommit!: () => void;
    const gate = new Promise<void>((resolve) => (releaseFirstCommit = resolve));
    let firstCommitReached!: () => void;
    const reached = new Promise<void>((resolve) => (firstCommitReached = resolve));
    vi.spyOn(internals, 'runGit').mockImplementation(async (args, ...rest) => {
      calls.push(args[0]);
      if (args[0] === 'commit' && calls.filter((call) => call === 'commit').length === 1) {
        firstCommitReached();
        await gate;
      }
      return original(args, ...rest);
    });

    await writeFile(path.join(dataPath, 'a.json'), '[]\n');
    repository.queueBackgroundCommit('insert:a');
    const first = repository.commitNow('first');
    // the first commit is in flight (slow): a burst of requests arrives meanwhile
    await reached;
    await writeFile(path.join(dataPath, 'b.json'), '[]\n');
    const burst = Array.from({ length: 20 }, (_, index) => repository.commitNow(`burst-${index}`));
    releaseFirstCommit();
    await Promise.all([first, ...burst]);

    // one commit for `first`, one shared by the whole burst (not 21)
    expect(calls.filter((call) => call === 'add')).toHaveLength(2);
    expect(calls.filter((call) => call === 'commit')).toHaveLength(2);
    expect(logs.filter((line) => line.includes('commit skipped'))).toHaveLength(0);
    const subject = (await git(dataPath, 'log', '-1', '--format=%s')).stdout;
    expect(subject).toContain('burst-0');
    expect(subject).toContain('burst-19');
  });

  it('auto-interval does not run git nor log at info level when nothing was written', async () => {
    vi.useFakeTimers();
    await create(1000);
    const runGit = vi.spyOn(repository as unknown as { runGit: (...args: unknown[]) => Promise<number> }, 'runGit');
    await vi.advanceTimersByTimeAsync(5000);
    expect(runGit).not.toHaveBeenCalled();
    expect(infoLogs).toEqual([]);
  });

  it('auto-interval commits when there are pending writes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await create(1000);
    await writeFile(path.join(dataPath, 'a.json'), '[]\n');
    repository.queueBackgroundCommit('insert:a');
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(async () => {
      expect((await git(dataPath, 'log', '-1', '--format=%s')).stdout).toContain('auto-interval');
    });
  });
});
