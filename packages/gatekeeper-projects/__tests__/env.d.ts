declare namespace Cloudflare {
  interface Env {
    TEST_PROJECTS: DurableObjectNamespace<import("./worker.js").TestProjects>;
  }
  interface GlobalProps {
    mainModule: typeof import("./worker.js");
  }
}
