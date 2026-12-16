import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import type { KnowledgeCapture } from './knowledge-capture-config.js';

export interface CaptureRequest {
  app: string;
  chat: string;
  dm: boolean;
  session: string;
  turn: string;
  message: string;
  input: string;
  thread?: boolean;
  sharedTopics?: boolean;
  root?: string;
  start: number;
  end: number;
  actor: string;
  settings: KnowledgeCapture;
  target: string;
}
export interface CaptureJob extends CaptureRequest {
  id: string;
  at: number;
  draft?: { title: string; body: string };
  receipt?: string;
  error?: string;
}
export interface CaptureSteps {
  allowed(job: CaptureRequest): boolean;
  summarize(job: CaptureJob): Promise<NonNullable<CaptureJob['draft']>>;
  append(job: CaptureJob): Promise<{ receipt: string; existing: boolean }>;
  notify(job: CaptureJob): Promise<void>;
}

// Only display known failure reasons. SDK errors can contain headers or message bodies.
export class CaptureError extends Error {}

export class CaptureQueue {
  private db: DatabaseSyncLike;
  private running?: Promise<void>;
  private notices = new Set<Promise<void>>();

  constructor(dir: string, private app: string, private steps: CaptureSteps) {
    this.db = openDatabaseSyncOrThrow(join(dir, 'knowledge-capture.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS captures (
        id TEXT PRIMARY KEY, app TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL
      )`);
  }

  private read(id: string) {
    const row = this.db.prepare('SELECT state, payload FROM captures WHERE app=? AND id=?').get(this.app, id) as
      { state: string; payload: string } | undefined;
    return row && { state: row.state, job: JSON.parse(row.payload) as CaptureJob };
  }

  private save(job: CaptureJob, state: string) {
    this.db.prepare('UPDATE captures SET state=?, payload=? WHERE app=? AND id=?')
      .run(state, JSON.stringify(job), this.app, job.id);
  }

  enqueue(input: CaptureRequest) {
    if (input.app !== this.app || !this.steps.allowed(input)) throw new CaptureError('收录已关闭或没有协管权限');
    const id = createHash('sha256').update(JSON.stringify([this.app, input.chat, input.session, input.turn, input.target])).digest('hex');
    const job: CaptureJob = { ...input, id, at: Date.now() };
    this.db.prepare("INSERT OR IGNORE INTO captures VALUES (?, ?, 'pending', ?)").run(id, this.app, JSON.stringify(job));
    const existing = this.read(id)!;
    if (existing.state === 'done' || existing.state === 'notice') {
      this.send({ ...existing.job, actor: input.actor });
      return 'done';
    }
    if (existing.state === 'failed') {
      if (existing.job.settings.scope === input.settings.scope && existing.job.settings.prompt === input.settings.prompt) {
        return this.retry(id, input.actor);
      }
      this.save(job, 'pending');
    }
    this.drain();
    return existing.state === 'running' ? 'running' : 'pending';
  }

  retry(id: string, actor: string) {
    const item = this.read(id);
    if (!item || item.state !== 'failed') throw new CaptureError('任务已处理，请查看收录结果');
    const job = { ...item.job, actor, error: undefined };
    if (!this.steps.allowed(job)) throw new CaptureError('权限或目标已变更，请从原回复重新收录');
    this.save(job, 'pending');
    this.drain();
    return 'pending';
  }

  // One daemon owns an app. Recover only its interrupted tasks at boot.
  recover() {
    this.db.prepare("UPDATE captures SET state='pending' WHERE app=? AND state='running'").run(this.app);
    const notices = this.db.prepare("SELECT payload FROM captures WHERE app=? AND state='notice'").all(this.app) as { payload: string }[];
    for (const row of notices) {
      const job = JSON.parse(row.payload) as CaptureJob;
      if (this.steps.allowed(job)) this.send(job);
    }
    this.drain();
  }

  private send(job: CaptureJob) {
    // A failed private notification must never re-run the writer.
    const pending = this.steps.notify(job).then(() => {
      if (this.read(job.id)?.state === 'notice') this.save(job, 'done');
    }).catch(() => console.warn('[knowledge-capture] private notification failed', job.id))
      .finally(() => this.notices.delete(pending));
    this.notices.add(pending);
  }

  private drain() {
    if (this.running) return;
    this.running = Promise.resolve().then(() => this.run()).catch(() => {
      this.running = undefined;
      console.warn('[knowledge-capture] queue interrupted');
    });
  }

  private async run() {
    for (;;) {
      const row = this.db.prepare("SELECT payload FROM captures WHERE app=? AND state='pending' ORDER BY rowid LIMIT 1")
        .get(this.app) as { payload: string } | undefined;
      if (!row) {
        this.running = undefined;
        return;
      }
      const job = JSON.parse(row.payload) as CaptureJob;
      this.save(job, 'running');
      try {
        if (!this.steps.allowed(job)) throw new CaptureError('权限或目标已变更');
        if (!job.draft) {
          job.draft = await this.steps.summarize(job);
          this.save(job, 'running');
        }
        if (!this.steps.allowed(job)) throw new CaptureError('权限或目标已变更，未继续写入');
        const result = await this.steps.append(job);
        job.receipt = result.receipt;
        // A matching marker proves the entry exists, not that this draft was saved.
        if (result.existing) delete job.draft;
        this.save(job, 'notice');
      } catch (error) {
        job.error = error instanceof CaptureError ? error.message
          : job.draft ? '写入未确认，请检查目标与编辑权限后重试' : '整理失败，请检查消息读取权限和模型后重试';
        this.save(job, 'failed');
      }
      this.send(job);
    }
  }

  async close() {
    await this.running;
    await Promise.all(this.notices);
    this.db.close();
  }
}
