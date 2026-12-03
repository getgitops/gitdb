import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { GitDbOptions } from '../types.ts';
import { GitDbLogger } from './logger.ts';
import { decodeEntityRows } from './file-manager.ts';
import {
  filterAuditEvents,
  formatAuditLogArgs,
  parseAuditLog,
  type AuditActor,
  type AuditQueryOptions,
  type AuditQueryResult,
} from '../core/audit.ts';

export type ResolvedGitDbOptions = Required<Omit<GitDbOptions, 'logger' | 'entities'>> & {
  logger: GitDbLogger;
  dataPath: string;
};

export class GitRepository {
  private readonly repoPath: string;
  private readonly repositoryUrl: string;
  private readonly branch: string;
  private readonly autoCommitIntervalMs: number;
  private readonly immediateCommitDelayMs: number;
  private readonly syncPollMs: number;
  private readonly syncMode: 'poll' | 'immediate';
  private readonly gitUserName: string;
  private readonly gitUserEmail: string;
  private readonly manifestPath: string;
  private readonly authToken: string;
  private readonly authUsername: string;
  private readonly logger: GitDbLogger;

  private hasPendingCommit = false;
  private pendingReasons = new Set<string>();
  private pendingActor: AuditActor | null = null;
  private commitTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private commitQueue: Promise<void> = Promise.resolve();
  /** Commit already queued behind the running operation that has not started yet: later requests join it. */
  private queuedCommit: Promise<void> | null = null;

  constructor(options: ResolvedGitDbOptions) {
    this.repositoryUrl = options.repositoryUrl;
    this.branch = options.branch;
    this.repoPath = options.dataPath;
    this.manifestPath = path.join(this.repoPath, 'gitdb.manifest.json');
    this.autoCommitIntervalMs = options.autoCommitIntervalMs;
    this.immediateCommitDelayMs = options.immediateCommitDelayMs;
    this.syncPollMs = Math.max(0, options.syncPollSeconds) * 1000;
    this.syncMode = options.syncMode;
    this.gitUserName = options.gitUserName;
    this.gitUserEmail = options.gitUserEmail;
    this.authToken = options.authToken;
    this.authUsername = options.authUsername;
    this.logger = options.logger;
  }

  async initialize(beforeTimers?: () => Promise<void>): Promise<void> {
    this.logger.info('[gitdb] initializing repository');

    if (!existsSync(this.repoPath)) {
      await mkdir(this.repoPath, { recursive: true });
    }

    if (!existsSync(path.join(this.repoPath, '.git'))) {
      this.logger.info('[gitdb] cloning repository');
      await this.runGit(['clone', this.getAuthenticatedUrl(), this.repoPath], false, process.cwd());
      this.logger.info('[gitdb] clone completed');
    } else if (this.authToken) {
      // keep origin in sync in case the token rotated since the last run
      await this.runGit(['remote', 'set-url', 'origin', this.getAuthenticatedUrl()]);
    }

    await this.ensureBranch();

    await this.runGit(['config', 'user.name', this.gitUserName]);
    await this.runGit(['config', 'user.email', this.gitUserEmail]);

    if (!existsSync(this.manifestPath)) {
      this.logger.info('[gitdb] writing manifest');
      await writeFile(
        this.manifestPath,
        `${JSON.stringify(
          {
            kind: 'gitdb',
            // never persist credentials: this file is committed to the repo itself
            repositoryUrl: this.sanitizedRepositoryUrl(),
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      this.hasPendingCommit = true;
      this.logger.info('[gitdb] manifest written');
    }

    await beforeTimers?.();

    this.intervalTimer = setInterval(() => {
      // nothing written since the last commit: do not even spawn git
      if (!this.hasPendingCommit && this.pendingReasons.size === 0) {
        this.logger.debug('[gitdb] auto-interval skipped, no writes since last commit');
        return;
      }
      void this.commitNow('auto-interval').catch(() => {
        // Background auto-commits must not create unhandled rejections.
      });
    }, this.autoCommitIntervalMs);

    if (this.syncMode === 'poll' && this.syncPollMs > 0) {
      this.syncTimer = setInterval(() => {
        void this.sync('auto-poll').catch(() => {
          // Background syncs must not create unhandled rejections.
        });
      }, this.syncPollMs);
    }
  }

  queueBackgroundCommit(reason: string, actor?: AuditActor): void {
    this.hasPendingCommit = true;
    this.pendingReasons.add(reason);
    if (actor) {
      // last actor to queue a change before the debounced commit fires wins the attribution
      this.pendingActor = actor;
    }

    if (this.commitTimer) {
      return;
    }

    this.commitTimer = setTimeout(() => {
      this.commitTimer = null;
      void this.commitNow('auto-background').catch(() => {
        // Background commits must not create unhandled rejections.
      });
    }, this.immediateCommitDelayMs);
  }

  commitNow(reason = 'manual'): Promise<void> {
    this.pendingReasons.add(reason);

    // a commit is already queued and has not started: it will pick up everything pending, so join it
    // instead of queueing another one that would find nothing to commit
    if (this.queuedCommit) {
      return this.queuedCommit;
    }

    const runCommit = async () => {
      this.queuedCommit = null;
      const reasons = Array.from(this.pendingReasons);
      const actor = this.pendingActor;
      this.pendingReasons.clear();
      this.pendingActor = null;

      // writes arriving while git runs set the flag again and are covered by their own commit
      this.hasPendingCommit = false;

      try {
        await this.runGit(['add', '-A']);
        if (!(await this.hasStagedChanges())) {
          this.logger.debug('[gitdb] commit skipped, no staged changes', { repoPath: this.repoPath, reasons });
          return;
        }

        this.logger.info('[gitdb] commit started');
        const message = `gitdb: ${reasons.join(', ') || 'update'} @ ${new Date().toISOString()}`;
        const commitArgs = ['commit', '-m', message];
        if (actor) {
          commitArgs.push('--author', `${actor.name} <${actor.email}>`);
        }
        await this.runGit(commitArgs);
        this.logger.info('[gitdb] commit completed');
      } catch (error) {
        // keep the work marked as pending so a later commit retries it
        this.hasPendingCommit = true;
        throw error;
      }

      if (this.syncMode === 'immediate') {
        // run inline (not via sync()) to avoid re-entering the commitQueue we're already inside
        await this.pushPendingCommits(reason);
      }
    };

    this.queuedCommit = this.commitQueue.then(runCommit, runCommit);
    this.commitQueue = this.queuedCommit;

    return this.queuedCommit;
  }

  /** Pushes the local commits that are ahead of the remote branch. Never commits. */
  async sync(reason = 'manual'): Promise<void> {
    const runSync = () => this.pushPendingCommits(reason);

    this.commitQueue = this.commitQueue.then(runSync, runSync);

    return this.commitQueue;
  }

  private async pushPendingCommits(reason: string): Promise<void> {
    const pending = await this.getPendingCommits();

    if (pending === 0) {
      this.logger.info('[gitdb] sync skipped, nothing to push', { repoPath: this.repoPath, reason });
      return;
    }

    const branch = await this.getCurrentBranch();
    this.logger.info('[gitdb] push started', { repoPath: this.repoPath, reason, branch, pending });

    try {
      await this.runGit(['push', '--set-upstream', 'origin', branch]);
      this.logger.info('[gitdb] push completed', { repoPath: this.repoPath, branch, pushed: pending });
    } catch (error) {
      this.logger.error('[gitdb] push failed', { repoPath: this.repoPath, branch, error: String(error) });
      throw error;
    }
  }

  /** Number of local commits not present on the remote branch. */
  async getPendingCommits(): Promise<number> {
    const branch = await this.getCurrentBranch();
    const remoteRef = `origin/${branch}`;

    const hasRemoteBranch = (await this.runGit(['rev-parse', '--verify', '--quiet', remoteRef], true)) === 0;
    const range = hasRemoteBranch ? `${remoteRef}..HEAD` : 'HEAD';

    const output = await this.captureGit(['rev-list', '--count', range], true);
    const count = Number.parseInt(output.trim(), 10);

    return Number.isNaN(count) ? 0 : count;
  }

  /** True when there is nothing pending to commit nor to push. */
  async isSynced(): Promise<boolean> {
    const pending = await this.getPendingCommits();
    if (pending > 0) {
      return false;
    }

    const dirty = (await this.captureGit(['status', '--porcelain'], true)).trim();
    return dirty.length === 0 && !this.hasPendingCommit;
  }

  /** Reads and parses the commit history into audit events, applying search/pagination. */
  async getAuditEvents(options: AuditQueryOptions = {}): Promise<AuditQueryResult> {
    const output = await this.captureGit(formatAuditLogArgs(), true);
    const events = parseAuditLog(output);
    return filterAuditEvents(events, options);
  }

  /** Contents of `<entity>.json` at a given revision, or null when it didn't exist there. */
  async getEntityFileAt(revision: string, entity: string): Promise<unknown[] | null> {
    try {
      const content = await this.captureGit(['show', `${revision}:${entity}.json`]);
      return await decodeEntityRows(content, (chunk) => this.captureGitBytes(['show', `${revision}:${chunk}`]));
    } catch {
      return null;
    }
  }

  /** Entity rows before and after the given commit, for row-level diffing. */
  async getEntityDiff(commitHash: string, entity: string): Promise<{ before: unknown[] | null; after: unknown[] | null }> {
    const [before, after] = await Promise.all([
      this.getEntityFileAt(`${commitHash}^`, entity),
      this.getEntityFileAt(commitHash, entity),
    ]);
    return { before, after };
  }

  async shutdown(): Promise<void> {
    this.logger.info('[gitdb] shutting down repository');

    if (this.commitTimer) {
      clearTimeout(this.commitTimer);
      this.commitTimer = null;
    }

    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }

    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }

    if (this.hasPendingCommit || this.pendingReasons.size > 0) {
      await this.commitNow('shutdown');
    }

    // no-op when nothing is pending, so safe to call regardless of syncMode
    await this.sync('shutdown').catch(() => {
      // Shutdown must not fail because the remote is unreachable.
    });

    await this.commitQueue;
    this.logger.info('[gitdb] repository shutdown completed', { repoPath: this.repoPath });
  }

  private async hasStagedChanges(): Promise<boolean> {
    const result = await this.runGit(['diff', '--cached', '--quiet'], true);
    return result !== 0;
  }

  /** Embeds the PAT as basic-auth credentials in the remote URL (persisted in .git/config on disk). */
  private getAuthenticatedUrl(): string {
    if (!this.authToken) {
      return this.repositoryUrl;
    }

    const url = new URL(this.repositoryUrl);
    url.username = this.authUsername;
    url.password = this.authToken;
    return url.toString();
  }

  /** Strips any embedded userinfo so credentials never reach the manifest, logs or API responses. */
  private sanitizedRepositoryUrl(): string {
    try {
      const url = new URL(this.repositoryUrl);
      url.username = '';
      url.password = '';
      return url.toString();
    } catch {
      return this.repositoryUrl;
    }
  }

  /**
   * Checks out the configured branch so commits and pushes target it instead of the clone's
   * default branch. Also fixes existing clones left on the wrong branch by a previous run.
   */
  private async ensureBranch(): Promise<void> {
    if (!this.branch) {
      return;
    }

    const current = (await this.captureGit(['rev-parse', '--abbrev-ref', 'HEAD'], true)).trim();
    if (current === this.branch) {
      return;
    }

    this.logger.info('[gitdb] switching branch', { repoPath: this.repoPath, from: current, to: this.branch });
    await this.runGit(['fetch', 'origin'], true);

    const hasLocal = (await this.runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${this.branch}`], true)) === 0;
    if (hasLocal) {
      await this.runGit(['checkout', this.branch]);
      return;
    }

    const hasRemote =
      (await this.runGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${this.branch}`], true)) === 0;
    if (hasRemote) {
      await this.runGit(['checkout', '--track', `origin/${this.branch}`]);
    } else {
      // branch does not exist locally or remotely yet: create it from the current HEAD
      await this.runGit(['checkout', '-b', this.branch]);
    }
  }

  private async getCurrentBranch(): Promise<string> {
    const branch = (await this.captureGit(['rev-parse', '--abbrev-ref', 'HEAD'], true)).trim();
    return branch && branch !== 'HEAD' ? branch : this.branch || 'main';
  }

  private async captureGit(args: string[], allowFailure = false): Promise<string> {
    return (await this.captureGitBytes(args, allowFailure)).toString('utf8');
  }

  private captureGitBytes(args: string[], allowFailure = false): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd: this.repoPath, stdio: 'pipe' });

      const stdout: Buffer[] = [];
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout.push(Buffer.from(chunk));
      });
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });

      child.on('error', reject);

      child.on('close', (code) => {
        if (!allowFailure && code !== 0) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr.trim()}`));
          return;
        }

        resolve(Buffer.concat(stdout));
      });
    });
  }

  private runGit(args: string[], allowFailure = false, cwd = this.repoPath): Promise<number> {
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, {
        cwd,
        stdio: 'pipe',
      });

      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });

      child.on('error', reject);

      child.on('close', (code) => {
        const exitCode = code ?? 1;
        if (!allowFailure && exitCode !== 0) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr.trim()}`));
          return;
        }

        resolve(exitCode);
      });
    });
  }
}
