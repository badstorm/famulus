// Notifications: short updates for the owner from modules or the agent, saved and sent on the bus so every client
// (the app, the channels a module forwards them to) sees them.
import type { EventEmitter } from 'events';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import { notifications } from '../db/schema';
import { affected, type Db } from '../db/sqlite';
import { logger } from '../utils/logger';

export interface Notification {
  id: number;
  createdAt: Date;
  text: string;
  /** A module's name, or "agent" for the notify_owner tool. */
  source: string;
  /** The run it comes from, when there is one. */
  runId: number | null;
  readAt: Date | null;
}

export interface NotificationInput {
  text: string;
  source: string;
  runId?: number | null;
}

export interface NotificationListOptions {
  /** Only the notifications with a smaller id: the next page. */
  before?: number;
  limit?: number;
  runId?: number;
}

export interface NotificationServiceOptions {
  db: () => Db | null;
  dbReady: () => Promise<unknown>;
  events: EventEmitter;
}

type Row = typeof notifications.$inferSelect;

export class NotificationService {
  constructor(private readonly opts: NotificationServiceOptions) {}

  private get db(): Db {
    const db = this.opts.db();
    if (!db) throw new Error('notifications: the database is not available');
    return db;
  }

  /** Once the migrations ran. */
  ready(): Promise<unknown> {
    return this.opts.dbReady();
  }

  async send(input: NotificationInput): Promise<Notification> {
    await this.ready();
    const text = String(input.text || '').trim();
    if (!text) throw new Error('a notification needs text');
    const source = String(input.source || '').trim() || 'core';
    const [row] = await this.db.insert(notifications)
      .values({ text, source, runId: input.runId ?? null }).returning();
    const notification = toNotification(row);
    this.opts.events.emit('notification', { notification });
    logger.info(`Notification [${notification.id}] (${notification.source}): ${text.split('\n')[0].slice(0, 160)}`);
    return notification;
  }

  /** Newest first; `before` and `limit` page the list, `runId` narrows it to one run. */
  async list(options: NotificationListOptions = {}): Promise<Notification[]> {
    await this.ready();
    const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
    const where = and(
      options.before != null ? lt(notifications.id, options.before) : undefined,
      options.runId != null ? eq(notifications.runId, options.runId) : undefined,
    );
    const rows = await this.db.select().from(notifications)
      .where(where).orderBy(desc(notifications.id)).limit(limit);
    return rows.map(toNotification);
  }

  async unread(): Promise<number> {
    await this.ready();
    const [row] = await this.db.select({ n: sql<number>`count(*)` }).from(notifications).where(isNull(notifications.readAt));
    return Number(row?.n ?? 0);
  }

  /** Marks one notification read; null when it does not exist. */
  async read(id: number): Promise<Notification | null> {
    await this.ready();
    const [row] = await this.db.select().from(notifications).where(eq(notifications.id, id));
    if (!row) return null;
    if (row.readAt) return toNotification(row);
    await this.db.update(notifications).set({ readAt: new Date() })
      .where(eq(notifications.id, id));
    const [fresh] = await this.db.select().from(notifications).where(eq(notifications.id, id));
    return fresh ? toNotification(fresh) : null;
  }

  /** Marks every unread notification read; how many there were. */
  async readAll(): Promise<number> {
    await this.ready();
    const res = await this.db.update(notifications).set({ readAt: new Date() }).where(isNull(notifications.readAt));
    return affected(res);
  }
}

function toNotification(row: Row): Notification {
  return {
    id: row.id, createdAt: row.createdAt, text: row.text, source: row.source,
    runId: row.runId ?? null, readAt: row.readAt ?? null,
  };
}
