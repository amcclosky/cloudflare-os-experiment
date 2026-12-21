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

/**
 * The Workshop's frame is sandboxed without `allow-forms`, so a browser drops every form
 * submission before its submit event fires, and the Kumo block's dialogs (create, import, fork)
 * submit through forms. Submit buttons and Enter in a field dispatch the submit event themselves,
 * which React's `onSubmit` handlers receive as usual; no handler here navigates, so nothing is lost.
 */
function submitForm(form: HTMLFormElement, submitter: HTMLElement | null, event: Event): void {
  event.preventDefault();
  form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter }));
}
document.addEventListener("click", (event) => {
  const button = (event.target as Element | null)?.closest?.("button, input[type=submit]") as
    HTMLButtonElement | HTMLInputElement | null;
  if (!button || button.type !== "submit" || button.disabled || !button.form) return;
  submitForm(button.form, button, event);
}, true);
document.addEventListener("keydown", (event) => {
  const field = event.target as HTMLInputElement | null;
  if (event.key !== "Enter" || event.isComposing || field?.tagName !== "INPUT" || !field.form) return;
  const submitter = field.form.querySelector<HTMLButtonElement>("button[type=submit]:not([disabled])");
  if (submitter) submitForm(field.form, submitter, event);
}, true);

/**
 * A phone's keyboard shrinks the Workshop's frame to the strip above it. A field that took focus
 * before the frame shrank, as a dialog's first field does when the dialog opens, is then below the
 * strip, and Safari doesn't scroll it back. So when the frame shrinks, bring the focused field into
 * view (the sheet scrolls as a whole in a frame that short; see styles.css).
 *
 * On a phone the frame resizes several times while the keyboard slides, and Safari scrolls the
 * field itself as it goes. Scrolling on every step fights Safari and makes the sheet jump, so this
 * waits until the frame has stopped resizing, and scrolls only a field that is still out of view.
 */
let resizeSettle: ReturnType<typeof setTimeout> | undefined;
window.addEventListener("resize", () => {
  clearTimeout(resizeSettle);
  resizeSettle = setTimeout(() => {
    const field = document.activeElement;
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return;
    const { top, bottom } = field.getBoundingClientRect();
    if (top < 0 || bottom > window.innerHeight) field.scrollIntoView({ block: "nearest" });
  }, 150);
});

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
