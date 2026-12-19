// The connect pages: the form a connect link opens, and the handler its submission posts to.

import {
  CONNECT_FORM_NONCE_FIELD, INVALID_LINK_HTML, connectFormHtml, connectHandoffPageHtml,
  errorPageHtml, formPageResponse, htmlResponse, readConnectForm,
} from "@gadgets/gatekeeper-kit/connect-pages";
import { NONCE_BYTES } from "@gadgets/gatekeeper-kit/connect-nonce";
import { stripTrailingSlashes } from "@gadgets/workshop-shared/gatekeeper";

/** Where this Worker is served from. The deploy sets `BASE_URL`; the default is the dev router's. */
export function getBaseUrl(env: Cloudflare.Env): string {
  return stripTrailingSlashes(env.BASE_URL || "http://localhost:8787/gatekeeper/fastmail");
}

/** The connect link for `accountId`: it opens the token form once. */
export function connectUrl(env: Cloudflare.Env, accountId: string, linkNonce: string): string {
  return `${getBaseUrl(env)}/${accountId}/${linkNonce}`;
}

const TOKEN_FIELD = "token";
const SUBMIT_SEGMENT = "token";
const DURABLE_OBJECT_ID = /^[0-9a-f]{64}$/;
const NONCE = new RegExp(`^[0-9a-f]{${NONCE_BYTES * 2}}$`);

function form(env: Cloudflare.Env, accountId: string, formNonce: string, error?: string): Response {
  return formPageResponse(connectFormHtml({
    title: "Connect Fastmail",
    intro: "In Fastmail, open Settings, then Privacy & Security, then Manage API tokens, and create a new " +
      "token. Choose JMAP as its type and give it the Email scope, Email submission too if " +
      "this connection may send mail, and Contacts if it may use your contacts, or Read-only " +
      "access to keep it from changing anything. " +
      "Then paste it here. Fastmail shows a token once.",
    action: `${getBaseUrl(env)}/${accountId}/${SUBMIT_SEGMENT}`,
    nonce: formNonce,
    fields: [{ name: TOKEN_FIELD, label: "API token", secret: true, placeholder: "fmu1-..." }],
    error,
  }), error === undefined ? 200 : 400);
}

/**
 * Serves `GET <base>/<account>/<linkNonce>`, the form a connect link opens, and
 * `POST <base>/<account>/token`, where it is submitted.
 * @returns The page to send, or `null` for a path that is neither.
 */
export async function handleConnect(
  req: Request, env: Cloudflare.Env, exports: Cloudflare.Exports,
): Promise<Response | null> {
  const base = new URL(getBaseUrl(env)).pathname.replace(/\/$/, "");
  const url = new URL(req.url);
  if (!url.pathname.startsWith(`${base}/`)) return null;
  const [accountId, last, ...rest] = url.pathname.slice(base.length + 1).split("/");
  if (rest.length > 0 || !DURABLE_OBJECT_ID.test(accountId ?? "")) return null;
  const account = exports.FastmailAccount.get(exports.FastmailAccount.idFromString(accountId));

  if (last === SUBMIT_SEGMENT) {
    const submitted = await readConnectForm(req, { origin: getBaseUrl(env) });
    if (submitted instanceof Response) return submitted;
    const formNonce = submitted.get(CONNECT_FORM_NONCE_FIELD) ?? "";
    const token = submitted.get(TOKEN_FIELD) ?? "";
    if (!NONCE.test(formNonce)) return htmlResponse(INVALID_LINK_HTML, 400);
    let result;
    try {
      result = await account.submitToken(formNonce, token);
    } catch (error) {
      return htmlResponse(errorPageHtml("Couldn't connect Fastmail",
        error instanceof Error ? error.message : "Start the connection again."), 502);
    }
    if (result === null) return htmlResponse(INVALID_LINK_HTML, 400);
    if ("retry" in result) return form(env, accountId, formNonce, result.retry);
    return htmlResponse(connectHandoffPageHtml(result.handoff));
  }

  if (req.method !== "GET" || !NONCE.test(last ?? "")) return null;
  const formNonce = await account.openForm(last);
  if (formNonce === null) return htmlResponse(INVALID_LINK_HTML, 400);
  return form(env, accountId, formNonce);
}
