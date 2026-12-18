// Device tokens for the client API: one per device, only the SHA-256 of the token is kept.
import * as crypto from 'crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/sqlite';
import { apiTokens } from '../db/schema';

export interface DeviceToken {
  id: number;
  device: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

const hashOf = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const toToken = (r: typeof apiTokens.$inferSelect): DeviceToken =>
  ({ id: r.id, device: r.device, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt, revokedAt: r.revokedAt });

// The last use is written at most once a minute per token.
const TOUCH_MS = 60_000;

export class DeviceTokens {
  constructor(private readonly db: () => Db) {}

  /** A new token for `device`: the only time the token itself is seen. */
  async create(device: string): Promise<{ id: number; token: string }> {
    const name = String(device || '').trim().slice(0, 100);
    if (!name) throw new Error('a token needs a device name');
    const token = `fam_${crypto.randomBytes(32).toString('base64url')}`;
    const [row] = await this.db().insert(apiTokens).values({ device: name, hash: hashOf(token) }).returning();
    return { id: row.id, token };
  }

  /** The token's row when it is valid (known and not revoked), else null. */
  async verify(token: string): Promise<DeviceToken | null> {
    if (!token || !token.startsWith('fam_')) return null;
    const [row] = await this.db().select().from(apiTokens)
      .where(and(eq(apiTokens.hash, hashOf(token)), isNull(apiTokens.revokedAt)));
    if (!row) return null;
    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > TOUCH_MS) {
      await this.db().update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, row.id));
    }
    return toToken(row);
  }

  async list(): Promise<DeviceToken[]> {
    return (await this.db().select().from(apiTokens).orderBy(desc(apiTokens.id))).map(toToken);
  }

  /** Revokes a token; false when it does not exist or was already revoked. */
  async revoke(id: number): Promise<boolean> {
    const res: any = await this.db().update(apiTokens).set({ revokedAt: new Date() })
      .where(and(eq(apiTokens.id, id), isNull(apiTokens.revokedAt)));
    return Number(res?.changes ?? 0) > 0;
  }
}
