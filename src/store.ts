import fs from 'node:fs';
import path from 'node:path';

export interface StoredEvent {
  receivedAt: string;
  eventType: string;
  eventId?: string;
  messageId?: string;
  chatId?: string;
  chatType?: string;
  senderOpenId?: string;
  messageType?: string;
  text?: string;
  payload: unknown;
}

export interface ReadEventsOptions {
  limit?: number;
  eventType?: string;
  chatId?: string;
}

export class EventStore {
  public readonly filePath: string;

  constructor(dataDir: string, fileName = 'events.jsonl') {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, fileName);
  }

  append(event: StoredEvent): void {
    fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
  }

  readRecent(options: ReadEventsOptions = {}): StoredEvent[] {
    if (!fs.existsSync(this.filePath)) {
      return [];
    }

    const limit = Math.max(1, options.limit ?? 20);
    const content = fs.readFileSync(this.filePath, 'utf8');
    const lines = content.split('\n').filter((line) => line.trim().length > 0);
    const matched: StoredEvent[] = [];

    for (let i = lines.length - 1; i >= 0 && matched.length < limit; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]) as StoredEvent;
        if (options.eventType && parsed.eventType !== options.eventType) {
          continue;
        }
        if (options.chatId && parsed.chatId !== options.chatId) {
          continue;
        }
        matched.push(parsed);
      } catch {
        // Ignore malformed lines if any.
      }
    }

    return matched.reverse();
  }
}

export class EventDeduplicator {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = 10 * 60 * 1000,
    private readonly maxEntries = 2000,
  ) {}

  isDuplicate(key: string | undefined, now = Date.now()): boolean {
    if (!key) {
      return false;
    }

    const existing = this.seen.get(key);
    if (existing !== undefined && now - existing < this.ttlMs) {
      return true;
    }

    this.seen.set(key, now);
    this.cleanup(now);
    return false;
  }

  private cleanup(now: number): void {
    if (this.seen.size <= this.maxEntries) {
      return;
    }

    for (const [key, ts] of this.seen.entries()) {
      if (now - ts >= this.ttlMs || this.seen.size > this.maxEntries) {
        this.seen.delete(key);
      }
    }
  }
}
