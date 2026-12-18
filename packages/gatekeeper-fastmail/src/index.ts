import { handleConnect } from "./connect.js";

export * from "./fastmail.js";
export { FastmailAccount } from "./account.js";

export default {
  async fetch(req: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
    return await handleConnect(req, env, ctx.exports) ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Cloudflare.Env>;
