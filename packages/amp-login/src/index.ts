// The Amp login bridge Worker (see bridge.ts). Its one Durable Object holds every single-use record
// and the key its ID tokens are signed with, so taking a record is atomic and the key never leaves it.

import { DurableObject } from "cloudflare:workers";
import { fetchAmpKey, handle, readConfig, type Store } from "./bridge.js";
import { generateSigningKey, type SigningKey } from "./jwt.js";

interface Env {
  AMP_LOGIN_STATE: DurableObjectNamespace<AmpLoginState>;
  [name: string]: unknown;
}

export class AmpLoginState extends DurableObject<Env> {
  #key!: SigningKey;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL)");
    // Before any call, so two first logins cannot each generate and store a different key.
    void ctx.blockConcurrencyWhile(async () => {
      let key = await ctx.storage.get<SigningKey>("signingKey");
      if (!key) {
        key = await generateSigningKey();
        await ctx.storage.put("signingKey", key);
      }
      this.#key = key;
    });
  }

  add(key: string, value: unknown, expiresAt: number): boolean {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM records WHERE expires_at <= ?", now);
    const inserted = this.ctx.storage.sql.exec(
      "INSERT INTO records (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING",
      key, JSON.stringify(value), expiresAt).rowsWritten;
    return inserted > 0;
  }

  take(key: string): unknown {
    const row = this.ctx.storage.sql.exec<{ value: string; expires_at: number }>(
      "DELETE FROM records WHERE key = ? RETURNING value, expires_at", key).toArray()[0];
    return row && row.expires_at > Date.now() ? JSON.parse(row.value) : undefined;
  }

  signingKey(): SigningKey {
    return this.#key;
  }
}

export default {
  async fetch(request, env) {
    const state = env.AMP_LOGIN_STATE.getByName("state");
    const store: Store = {
      add: (key, value, expiresAt) => state.add(key, value, expiresAt),
      take: (key) => state.take(key),
      signingKey: () => state.signingKey(),
    };
    return handle(request, readConfig(env), {
      store,
      ampKey: fetchAmpKey,
      now: Date.now,
      log: (event) => console.log(JSON.stringify(event)),
    });
  },
} satisfies ExportedHandler<Env>;
