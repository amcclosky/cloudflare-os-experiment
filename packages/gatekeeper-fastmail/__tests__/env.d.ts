/// <reference types="@cloudflare/vitest-plugin/types" />

// The workerd suite's test-only bindings, declared in `vitest.config.ts` rather than
// `wrangler.jsonc`, added to the `Cloudflare.Env` the pool types `env` as.

import type { FastmailAccount } from "../src/account.js";
import type { TestHooks } from "./worker.js";

declare global {
  namespace Cloudflare {
    interface Env {
      FASTMAIL_ACCOUNT: DurableObjectNamespace<FastmailAccount>;
      TEST_HOOKS: DurableObjectNamespace<TestHooks>;
    }
  }
}
