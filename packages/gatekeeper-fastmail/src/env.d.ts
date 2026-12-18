declare namespace Cloudflare {
  interface Env {
    /** This Worker's public base URL, `<origin>/gatekeeper/<slug>`. The deploy sets it. */
    BASE_URL?: string;
  }
}
