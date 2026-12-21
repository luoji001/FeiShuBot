import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SeenMessageRecord {
  messageId: string;
  source: string;
  chatId?: string;
  senderId?: string;
  taskGuid?: string;
  summary?: string;
  createdAt: string;
}

interface RawSeenRow {
  message_id: string;
  source: string;
  chat_id: string | null;
  sender_id: string | null;
  task_guid: string | null;
  summary: string | null;
  created_at: string;
}

/**
 * 本地 SQLite 去重库（data/seen.db），按 message_id 持久化记账，服务重启不丢失。
 */
export class SeenMessageStore {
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
      CREATE TABLE IF NOT EXISTS seen_messages (
        message_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        chat_id TEXT,
        sender_id TEXT,
        task_guid TEXT,
        summary TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_seen_messages_created_at ON seen_messages(created_at DESC);
    `);
  }

  getMeta(key: string): string | null {
    const stmt = this.db.prepare('SELECT value FROM meta WHERE key = ? LIMIT 1');
    const row = stmt.get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    const stmt = this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    stmt.run(key, value);
  }

  getLastSuccessPollMs(): number | null {
    const raw = this.getMeta('last_success_poll_ms');
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  setLastSuccessPollMs(ms: number): void {
    this.setMeta('last_success_poll_ms', String(Math.floor(ms)));
  }

  has(messageId: string): boolean {
    const stmt = this.db.prepare('SELECT 1 FROM seen_messages WHERE message_id = ? LIMIT 1');
    const row = stmt.get(messageId);
    return row !== undefined;
  }

  get(messageId: string): SeenMessageRecord | null {
    const stmt = this.db.prepare(
      'SELECT message_id, source, chat_id, sender_id, task_guid, summary, created_at FROM seen_messages WHERE message_id = ? LIMIT 1',
    );
    const row = stmt.get(messageId) as RawSeenRow | undefined;
    if (!row) return null;
    return {
      messageId: row.message_id,
      source: row.source,
      chatId: row.chat_id ?? undefined,
      senderId: row.sender_id ?? undefined,
      taskGuid: row.task_guid ?? undefined,
      summary: row.summary ?? undefined,
      createdAt: row.created_at,
    };
  }

  markSeen(record: Omit<SeenMessageRecord, 'createdAt'> & { createdAt?: string }): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO seen_messages (
        message_id, source, chat_id, sender_id, task_guid, summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      record.messageId,
      record.source,
      record.chatId ?? null,
      record.senderId ?? null,
      record.taskGuid ?? null,
      record.summary ?? null,
      record.createdAt ?? new Date().toISOString(),
    );
  }

  count(): number {
    const stmt = this.db.prepare('SELECT COUNT(*) AS cnt FROM seen_messages');
    const row = stmt.get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  listRecent(limit = 20): SeenMessageRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const stmt = this.db.prepare(
      'SELECT message_id, source, chat_id, sender_id, task_guid, summary, created_at FROM seen_messages ORDER BY created_at DESC LIMIT ?',
    );
    const rows = stmt.all(safeLimit) as unknown as RawSeenRow[];
    return rows.map((row) => ({
      messageId: row.message_id,
      source: row.source,
      chatId: row.chat_id ?? undefined,
      senderId: row.sender_id ?? undefined,
      taskGuid: row.task_guid ?? undefined,
      summary: row.summary ?? undefined,
      createdAt: row.created_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
