// Workspaces (one folder per subject) and the conversations in them.
import * as fs from 'fs';
import * as path from 'path';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/sqlite';
import { conversations, workspaces } from '../db/schema';
import type { Conversation, Workspace } from './types';

/** A folder name from a free text: lowercase ASCII, digits and dashes. */
export function slugify(text: string): string {
  const slug = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return slug || 'workspace';
}

export const toWorkspace = (row: typeof workspaces.$inferSelect): Workspace =>
  ({ id: row.id, key: row.key, name: row.name, path: row.path });

const toConversation = (row: typeof conversations.$inferSelect): Conversation => ({
  id: row.id, workspaceId: row.workspaceId, key: row.key, title: row.title, summary: row.summary, harnessRef: row.harnessRef,
});

export class Workspaces {
  constructor(private readonly db: () => Db, private readonly root: () => string) {}

  /** The workspace of `key`, created with its folder on first use. `path` places it outside the workspaces folder. */
  async get(key: string, opts: { name?: string; path?: string } = {}): Promise<Workspace> {
    const k = String(key || '').trim();
    if (!k) throw new Error('a workspace needs a key');
    let [row] = await this.db().select().from(workspaces).where(eq(workspaces.key, k));
    if (!row) {
      const name = opts.name?.trim() || k;
      const dir = opts.path ? path.resolve(opts.path) : await this.freePath(slugify(name));
      [row] = await this.db().insert(workspaces).values({ key: k, name, path: dir }).onConflictDoNothing().returning();
      if (!row) [row] = await this.db().select().from(workspaces).where(eq(workspaces.key, k));
    } else if (opts.name?.trim() && opts.name.trim() !== row.name) {
      [row] = await this.db().update(workspaces).set({ name: opts.name.trim() }).where(eq(workspaces.id, row.id)).returning();
    }
    fs.mkdirSync(row.path, { recursive: true });
    return toWorkspace(row);
  }

  async byId(id: number): Promise<Workspace | null> {
    const [row] = await this.db().select().from(workspaces).where(eq(workspaces.id, id));
    return row ? toWorkspace(row) : null;
  }

  async list(): Promise<Workspace[]> {
    return (await this.db().select().from(workspaces).orderBy(workspaces.name)).map(toWorkspace);
  }

  // A folder no other workspace uses and nothing occupies: <slug>, <slug>-2, ...
  private async freePath(slug: string): Promise<string> {
    const root = this.root();
    for (let n = 1; ; n++) {
      const dir = path.join(root, n === 1 ? slug : `${slug}-${n}`);
      const [taken] = await this.db().select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.path, dir));
      if (!taken && !fs.existsSync(dir)) return dir;
    }
  }
}

export class Conversations {
  constructor(private readonly db: () => Db) {}

  /** The conversation of `key` in the workspace, created on first use. */
  async get(workspace: Workspace | number, key: string, opts: { title?: string } = {}): Promise<Conversation> {
    const workspaceId = typeof workspace === 'number' ? workspace : workspace.id;
    const k = String(key || '').trim();
    if (!k) throw new Error('a conversation needs a key');
    const where = and(eq(conversations.workspaceId, workspaceId), eq(conversations.key, k));
    let [row] = await this.db().select().from(conversations).where(where);
    if (!row) {
      [row] = await this.db().insert(conversations).values({ workspaceId, key: k, title: opts.title || null })
        .onConflictDoNothing().returning();
      if (!row) [row] = await this.db().select().from(conversations).where(where);
    }
    return toConversation(row);
  }

  /** The first existing conversation among `keys` (e.g. the Message-IDs an email refers to), or null. */
  async find(workspace: Workspace | number, keys: string[]): Promise<Conversation | null> {
    const workspaceId = typeof workspace === 'number' ? workspace : workspace.id;
    const wanted = keys.map((k) => String(k || '').trim()).filter(Boolean);
    if (!wanted.length) return null;
    const rows = await this.db().select().from(conversations)
      .where(and(eq(conversations.workspaceId, workspaceId), inArray(conversations.key, wanted)));
    const row = wanted.map((k) => rows.find((r) => r.key === k)).find(Boolean);
    return row ? toConversation(row) : null;
  }

  async byId(id: number): Promise<Conversation | null> {
    const [row] = await this.db().select().from(conversations).where(eq(conversations.id, id));
    return row ? toConversation(row) : null;
  }

  /** The conversations of a workspace, most recently active first. */
  async list(workspace: Workspace | number): Promise<(Conversation & { updatedAt: Date })[]> {
    const workspaceId = typeof workspace === 'number' ? workspace : workspace.id;
    const rows = await this.db().select().from(conversations).where(eq(conversations.workspaceId, workspaceId))
      .orderBy(desc(conversations.updatedAt));
    return rows.map((r) => ({ ...toConversation(r), updatedAt: r.updatedAt }));
  }
}
