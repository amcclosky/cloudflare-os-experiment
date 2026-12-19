import { handleConnect } from "./connect.js";
import { handlePush } from "./hooks.js";

export * from "./fastmail.js";
export { FastmailAccount } from "./account.js";
export { FastmailHookController, FastmailHookDriver } from "./hooks.js";

export default {
  async fetch(req: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
    return await handlePush(req, env, ctx.exports) ?? await handleConnect(req, env, ctx.exports)
      ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Cloudflare.Env>;
