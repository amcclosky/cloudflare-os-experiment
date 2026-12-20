import { parseProjectUrl } from "./names.js";

export {
  GatekeeperVendor,
  ProjectGatekeeper,
  ProjectsAccount,
  ProjectsVerifier,
} from "./projects.js";

export default {
  /**
   * A project's URL, `<BASE_URL>/<project>`, is the address a connection names it by. Opened in a
   * browser it goes to the Projects page, which lists it; nothing else is served here.
   */
  async fetch(request: Request, env: Cloudflare.Env): Promise<Response> {
    const base = (env.BASE_URL || "http://localhost:8787/gatekeeper/projects").replace(/\/+$/, "");
    if (request.method === "GET" && parseProjectUrl(base, request.url) !== undefined) {
      return Response.redirect(new URL("/gatekeepers/projects", request.url).href, 302);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Cloudflare.Env>;
