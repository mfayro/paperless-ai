import { createHmac } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { AdapterFactory, AdapterPayload } from 'oidc-provider';
import type { AppContext } from '../context.js';
import { open, seal } from '../util/secretBox.js';

// Separate from document data. Tokens and session handles must never be plaintext database keys.
export function oauthStore(ctx: AppContext, policy: string, persist: boolean) {
  const secret = ctx.cfg.security.jwtSecret;
  if (!secret) throw new Error('Missing instance secret');
  const index = (value: string) =>
    createHmac('sha256', secret)
      .update('mcp-oauth\0' + policy + '\0' + value)
      .digest('hex');
  const db = new Database(persist ? path.join(ctx.dataDir, 'mcp-oauth.db') : ':memory:');
  db.exec(`CREATE TABLE IF NOT EXISTS records(
 id TEXT PRIMARY KEY, uid TEXT, grant_ref TEXT, expires INTEGER NOT NULL, payload TEXT NOT NULL, consumed INTEGER
 );
 CREATE INDEX IF NOT EXISTS expiry ON records(expires);
 CREATE INDEX IF NOT EXISTS owner ON records(grant_ref);
 CREATE INDEX IF NOT EXISTS session_uid ON records(uid);`);
  const now = () => Math.floor(Date.now() / 1000);
  const prune = db.prepare('DELETE FROM records WHERE expires<=?');
  const upsert = db.prepare('INSERT OR REPLACE INTO records(id,uid,grant_ref,expires,payload) VALUES(?,?,?,?,?)');
  const lookup = db.prepare('SELECT id,payload,consumed FROM records WHERE id=? AND expires>?');
  const session = db.prepare('SELECT id,payload,consumed FROM records WHERE uid=? AND expires>?');
  const consume = db.prepare('UPDATE records SET consumed=? WHERE id=? AND consumed IS NULL AND expires>?');
  const destroy = db.prepare('DELETE FROM records WHERE id=?');
  const revoke = db.prepare('DELETE FROM records WHERE grant_ref=?');
  function read(row: unknown) {
    if (!row) return;
    const { id, payload, consumed } = row as { id: string; payload: string; consumed: number | null };
    const plain = open(payload, secret, 'mcp-oauth:' + id);
    if (!plain) return;
    const data = JSON.parse(plain) as AdapterPayload;
    if (consumed) data.consumed = consumed;
    return data;
  }
  const adapter: AdapterFactory = (model) => {
    const key = (id: string) => index(model + ':' + id);
    return {
      async upsert(id, data, ttl) {
        if (!ttl || ttl <= 0) throw new Error('Missing OAuth expiration');
        prune.run(now());
        const ref = key(id);
        upsert.run(
          ref,
          model === 'Session' && data.uid ? index('uid:' + data.uid) : null,
          data.grantId ? index('grant:' + data.grantId) : null,
          now() + ttl,
          seal(JSON.stringify(data), secret, 'mcp-oauth:' + ref),
        );
      },
      async find(id) {
        return read(lookup.get(key(id), now()));
      },
      async findByUid(uid) {
        return read(session.get(index('uid:' + uid), now()));
      },
      async findByUserCode() {
        return undefined;
      },
      async consume(id) {
        if (!consume.run(now(), key(id), now()).changes) throw new Error('Invalid OAuth transaction');
      },
      async destroy(id) {
        destroy.run(key(id));
      },
      async revokeByGrantId(id) {
        revoke.run(index('grant:' + id));
      },
    };
  };
  return { adapter, close: () => db.close() };
}
