import { createRoot } from "react-dom/client";
import { RpcTarget, newMessagePortRpcSession, type RpcStub } from "capnweb";
import { Toasty } from "@cloudflare/kumo";
import type {
  GatekeeperAppTheme,
  GatekeeperAppThemeHost,
  GatekeeperAppThemeReceiver,
} from "@gadgets/workshop-shared/theme";
import type { ProjectsAppApi } from "../src/app-api";
import { ProjectsPage } from "./ProjectsPage";
import { applyAppTheme } from "./theme";
import "./styles.css";

class AppIframe extends RpcTarget implements GatekeeperAppThemeReceiver {
  setTheme(theme: GatekeeperAppTheme): void {
    applyAppTheme(theme);
  }
}

/** What the Workshop hands the page: the gatekeeper's `ui`, and its appearance. */
interface HostCapability extends GatekeeperAppThemeHost {
  readonly ui: RpcStub<ProjectsAppApi>;
}

const element = document.getElementById("root");
if (!element) throw new Error("Missing Projects page root.");

const { port1, port2 } = new MessageChannel();
window.parent.postMessage({ type: "handshake" }, "*", [port2]);
const iframe = new AppIframe();
const host = newMessagePortRpcSession<HostCapability>(port1, iframe);
host.subscribeTheme(iframe).then(applyAppTheme).catch(() => {});

createRoot(element).render(
  <Toasty>
    <ProjectsPage api={host.ui} />
  </Toasty>,
);
