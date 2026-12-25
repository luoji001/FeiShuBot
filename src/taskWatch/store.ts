import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type TaskAckStatus =
  | 'baseline_existing'
  | 'sent'
  | 'skipped_historical'
  | 'skipped_auto_ack_disabled'
  | 'skipped_bot_not_in_chat'
  | 'skipped_filtered'
  | 'failed';

export type TaskDoneStatus =
  | 'baseline_existing'
  | 'sent'
  | 'skipped_historical'
  | 'skipped_already_replied_done'
  | 'skipped_bot_not_in_chat'
  | 'skipped_filtered'
  | 'failed';

export type CommentProcessStatus =
  | 'baseline_existing'
  | 'sent'
  | 'skipped_not_owner'
  | 'skipped_non_command'
  | 'skipped_bot_not_in_chat'
  | 'skipped_filtered'
  | 'skipped_inline_image'
  | 'failed';

export interface WatchedTaskRecord {
  taskGuid: string;
  chatId?: string;
  chatName?: string;
  messageId?: string;
  summary?: string;
  taskCreatedAtMs?: number;
  ackStatus: TaskAckStatus;
  ackReplyMessageId?: string;
  doneStatus?: TaskDoneStatus;
  doneReplyMessageId?: string;
  firstSeenAt: string;
  updatedAt: string;
}

export interface ProcessedCommentRecord {
  commentId: string;
  taskGuid: string;
  command: string;
  status: CommentProcessStatus;
  replyMessageId?: string;
  replyText?: string;
  processedAt: string;
}

interface RawTaskRow {
  task_guid: string;
  chat_id: string | null;
  chat_name: string | null;
  message_id: string | null;
  summary: string | null;
  task_created_at_ms: number | null;
  ack_status: TaskAckStatus;
  ack_reply_message_id: string | null;
  done_status: TaskDoneStatus | null;
  done_reply_message_id: string | null;
  first_seen_at: string;
  updated_at: string;
}

interface RawCommentRow {
  comment_id: string;
  task_guid: string;
  command: string;
  status: CommentProcessStatus;
  reply_message_id: string | null;
  reply_text: string | null;
  processed_at: string;
}

/**
 * 本地 SQLite 状态库（data/task-watch.db）：
 * 记录初始化基线时间、已处理待办的回执状态以及已执行评论指令，严格防重发与防历史刷屏。
 */
export class TaskWatchStore {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watched_tasks (
        task_guid TEXT PRIMARY KEY,
        chat_id TEXT,
        chat_name TEXT,
        message_id TEXT,
        summary TEXT,
        task_created_at_ms INTEGER,
        ack_status TEXT NOT NULL,
        ack_reply_message_id TEXT,
        done_status TEXT,
        done_reply_message_id TEXT,
        first_seen_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_watched_tasks_updated ON watched_tasks(updated_at DESC);
      CREATE TABLE IF NOT EXISTS processed_comments (
        comment_id TEXT PRIMARY KEY,
        task_guid TEXT NOT NULL,
        command TEXT NOT NULL,
        status TEXT NOT NULL,
        reply_message_id TEXT,
        reply_text TEXT,
        processed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_processed_comments_time ON processed_comments(processed_at DESC);
      CREATE TABLE IF NOT EXISTS sent_attachments (
        attachment_guid TEXT PRIMARY KEY,
        task_guid TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        file_name TEXT,
        image_key TEXT,
        sent_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sent_attachments_task ON sent_attachments(task_guid);
    `);

    // 兼容存量库：若已有 watched_tasks 表缺 done_status / done_reply_message_id 列，安全补列
    const cols = this.db.prepare('PRAGMA table_info(watched_tasks)').all() as Array<{ name?: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('done_status')) {
      this.db.exec('ALTER TABLE watched_tasks ADD COLUMN done_status TEXT;');
    }
    if (!colNames.has('done_reply_message_id')) {
      this.db.exec('ALTER TABLE watched_tasks ADD COLUMN done_reply_message_id TEXT;');
    }
  }

  getBaselineTimeMs(): number | null {
    const stmt = this.db.prepare("SELECT value FROM meta WHERE key = 'baseline_time_ms' LIMIT 1");
    const row = stmt.get() as { value?: string } | undefined;
    if (!row?.value) return null;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  setBaselineTimeMs(ms: number): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('baseline_time_ms', ?)",
    );
    stmt.run(String(Math.floor(ms)));
  }

  getDoneBaselineTimeMs(): number | null {
    const stmt = this.db.prepare("SELECT value FROM meta WHERE key = 'done_baseline_time_ms' LIMIT 1");
    const row = stmt.get() as { value?: string } | undefined;
    if (!row?.value) return null;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  setDoneBaselineTimeMs(ms: number): void {
    const stmt = this.db.prepare(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('done_baseline_time_ms', ?)",
    );
    stmt.run(String(Math.floor(ms)));
  }

  getTask(taskGuid: string): WatchedTaskRecord | null {
    const stmt = this.db.prepare(
      'SELECT task_guid, chat_id, chat_name, message_id, summary, task_created_at_ms, ack_status, ack_reply_message_id, done_status, done_reply_message_id, first_seen_at, updated_at FROM watched_tasks WHERE task_guid = ? LIMIT 1',
    );
    const row = stmt.get(taskGuid) as RawTaskRow | undefined;
    if (!row) return null;
    return {
      taskGuid: row.task_guid,
      chatId: row.chat_id ?? undefined,
      chatName: row.chat_name ?? undefined,
      messageId: row.message_id ?? undefined,
      summary: row.summary ?? undefined,
      taskCreatedAtMs: row.task_created_at_ms ?? undefined,
      ackStatus: row.ack_status,
      ackReplyMessageId: row.ack_reply_message_id ?? undefined,
      doneStatus: row.done_status ?? undefined,
      doneReplyMessageId: row.done_reply_message_id ?? undefined,
      firstSeenAt: row.first_seen_at,
      updatedAt: row.updated_at,
    };
  }

  upsertTask(record: {
    taskGuid: string;
    chatId?: string;
    chatName?: string;
    messageId?: string;
    summary?: string;
    taskCreatedAtMs?: number;
    ackStatus?: TaskAckStatus;
    ackReplyMessageId?: string;
    doneStatus?: TaskDoneStatus;
    doneReplyMessageId?: string;
    nowIso?: string;
  }): void {
    const existing = this.getTask(record.taskGuid);
    const now = record.nowIso ?? new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO watched_tasks (
        task_guid, chat_id, chat_name, message_id, summary, task_created_at_ms,
        ack_status, ack_reply_message_id, done_status, done_reply_message_id,
        first_seen_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      record.taskGuid,
      record.chatId ?? existing?.chatId ?? null,
      record.chatName ?? existing?.chatName ?? null,
      record.messageId ?? existing?.messageId ?? null,
      record.summary ?? existing?.summary ?? null,
      record.taskCreatedAtMs ?? existing?.taskCreatedAtMs ?? null,
      record.ackStatus ?? existing?.ackStatus ?? 'baseline_existing',
      record.ackReplyMessageId ?? existing?.ackReplyMessageId ?? null,
      record.doneStatus ?? existing?.doneStatus ?? null,
      record.doneReplyMessageId ?? existing?.doneReplyMessageId ?? null,
      existing?.firstSeenAt ?? now,
      now,
    );
  }

  hasSentDoneComment(taskGuid: string, doneTemplate: string): boolean {
    const stmt = this.db.prepare(`
      SELECT 1 FROM processed_comments
      WHERE task_guid = ? AND status = 'sent'
        AND (LOWER(command) IN ('/done', '/完成') OR reply_text = ?)
      LIMIT 1
    `);
    return stmt.get(taskGuid, doneTemplate) !== undefined;
  }

  hasProcessedComment(commentId: string): boolean {
    const stmt = this.db.prepare('SELECT 1 FROM processed_comments WHERE comment_id = ? LIMIT 1');
    return stmt.get(commentId) !== undefined;
  }

  hasSentAttachment(attachmentGuid: string): boolean {
    const stmt = this.db.prepare('SELECT 1 FROM sent_attachments WHERE attachment_guid = ? LIMIT 1');
    return stmt.get(attachmentGuid) !== undefined;
  }

  markAttachmentSent(record: {
    attachmentGuid: string;
    taskGuid: string;
    commentId: string;
    fileName?: string;
    imageKey?: string;
    sentAt?: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO sent_attachments (
        attachment_guid, task_guid, comment_id, file_name, image_key, sent_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      record.attachmentGuid,
      record.taskGuid,
      record.commentId,
      record.fileName ?? null,
      record.imageKey ?? null,
      record.sentAt ?? new Date().toISOString(),
    );
  }

  markCommentProcessed(record: {
    commentId: string;
    taskGuid: string;
    command: string;
    status: CommentProcessStatus;
    replyMessageId?: string;
    replyText?: string;
    processedAt?: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO processed_comments (
        comment_id, task_guid, command, status, reply_message_id, reply_text, processed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      record.commentId,
      record.taskGuid,
      record.command,
      record.status,
      record.replyMessageId ?? null,
      record.replyText ?? null,
      record.processedAt ?? new Date().toISOString(),
    );
  }

  getStats(): {
    watchedTasks: number;
    processedComments: number;
    sentReplies: number;
    sentAttachments: number;
  } {
    const t = this.db.prepare('SELECT COUNT(*) AS cnt FROM watched_tasks').get() as { cnt?: number };
    const c = this.db.prepare('SELECT COUNT(*) AS cnt FROM processed_comments').get() as { cnt?: number };
    const s1 = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM watched_tasks WHERE ack_status = 'sent'")
      .get() as { cnt?: number };
    const s2 = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM watched_tasks WHERE done_status = 'sent'")
      .get() as { cnt?: number };
    const s3 = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM processed_comments WHERE status = 'sent'")
      .get() as { cnt?: number };
    const a = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM sent_attachments')
      .get() as { cnt?: number };
    return {
      watchedTasks: Number(t?.cnt ?? 0),
      processedComments: Number(c?.cnt ?? 0),
      sentReplies: Number(s1?.cnt ?? 0) + Number(s2?.cnt ?? 0) + Number(s3?.cnt ?? 0),
      sentAttachments: Number(a?.cnt ?? 0),
    };
  }

  listRecentTasks(limit = 10): WatchedTaskRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const rows = this.db
      .prepare(
        'SELECT task_guid, chat_id, chat_name, message_id, summary, task_created_at_ms, ack_status, ack_reply_message_id, done_status, done_reply_message_id, first_seen_at, updated_at FROM watched_tasks ORDER BY updated_at DESC LIMIT ?',
      )
      .all(safeLimit) as unknown as RawTaskRow[];
    return rows.map((row) => ({
      taskGuid: row.task_guid,
      chatId: row.chat_id ?? undefined,
      chatName: row.chat_name ?? undefined,
      messageId: row.message_id ?? undefined,
      summary: row.summary ?? undefined,
      taskCreatedAtMs: row.task_created_at_ms ?? undefined,
      ackStatus: row.ack_status,
      ackReplyMessageId: row.ack_reply_message_id ?? undefined,
      doneStatus: row.done_status ?? undefined,
      doneReplyMessageId: row.done_reply_message_id ?? undefined,
      firstSeenAt: row.first_seen_at,
      updatedAt: row.updated_at,
    }));
  }

  listRecentComments(limit = 10): ProcessedCommentRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const rows = this.db
      .prepare(
        'SELECT comment_id, task_guid, command, status, reply_message_id, reply_text, processed_at FROM processed_comments ORDER BY processed_at DESC LIMIT ?',
      )
      .all(safeLimit) as unknown as RawCommentRow[];
    return rows.map((row) => ({
      commentId: row.comment_id,
      taskGuid: row.task_guid,
      command: row.command,
      status: row.status,
      replyMessageId: row.reply_message_id ?? undefined,
      replyText: row.reply_text ?? undefined,
      processedAt: row.processed_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
