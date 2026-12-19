# amp-login

Lets an Amp orb sign in to the deployment as a dedicated Amp account, for checking changes against production, without any long-lived secret on the Amp side. The orb proves who it is with an [Amp workload identity token](https://ampcode.com/docs/orbs/handling-secrets#oidc). Cloudflare Access issues the session, so the Workshop needs no code change and trusts nothing new: it verifies an ordinary Access token for the Amp account's email.

```sh
export AMP_LOGIN_ORIGIN=https://amp-login.example.com

# A one-time URL for a browser, good for two minutes:
node packages/amp-login/bin/amp-login.ts url --next /

# An Access token for API calls. It lasts as long as the Amp policy's session duration:
CF_ACCESS_TOKEN=$(node packages/amp-login/bin/amp-login.ts token) \
  curl -H "cf-access-token: $CF_ACCESS_TOKEN" https://os.example.com/api/version
```

## How it works

1. The orb runs `amp orb id-token --audience <bridge origin> --ttl-seconds 300` and POSTs it to `/exchange`. The bridge checks the RS256 signature against Amp's JWKS, the issuer, the audience, an expiry no more than five minutes after issue, `token_use: exchanged`, that the thread cannot be steered by anyone but its owner, and that its workspace and project (and user, when the rule names users) are in `ampLogin.allow`. Each token's `jti` is accepted once. The answer is a login URL holding a random ticket.
2. `GET /start?ticket=…` spends the ticket, sets a two-minute cookie on the bridge's hostname, and redirects to `/gatekeeper/amplogin/land` on the public origin.
3. A path-scoped Access application covers just that path, with the bridge as its only login method and instant auth, so Access sends the browser to `/authorize` with no login page. The bridge spends the cookie and redirects to the team's callback with a one-minute code.
4. Access's servers POST the code and the client secret to `/token`. The bridge returns an ID token for `ampLogin.email`, with the orb's thread, user and project as extra claims, signed by a key its Durable Object generated and never exports. Access then signs the account in to the landing's application and starts its global session.
5. The router forwards the landing to the bridge, which sends the browser on to the page it asked for. There the main Access application signs it in from the global session, with no login page.

Without a cookie from a fresh ticket, `/authorize` refuses, so neither Access application can be entered through the bridge any other way. Every record is single use, held in one Durable Object, and taken atomically.

## What the Amp account can reach

It is an ordinary, non-administrator Cloudflare OS user. It sees what it creates and what is shared with it. It cannot open `/admin`, and on a deployment the `cf-os api` CLI refuses it, because the Workshop limits the CLI to administrators. Its Gatekeeper connections are its own: connecting one, such as a test Fastmail account, gives it that account's data and nothing of anyone else's.

The account signs in on the public origin, the only hostname the Gatekeepers' connect flows and their handoff work on, so it can connect Gatekeepers like any user. The bridge only ever asserts `ampLogin.email`, and the Access policy for that email requires the bridge as its login method, so nobody can claim the Amp account another way, and the bridge can claim nobody else.

## Setup

1. Pick the bridge's hostname, in an active zone of the account, and the Amp account's email. Then generate a client secret and keep it out of the terminal history and the thread, for example `openssl rand -hex 32 > /tmp/amp-login-secret`.
2. Set it on the bridge Worker before the first deploy, and keep it out of the thread too: an agent can have the Cloudflare API generate it and set it on the Worker and the provider in one call. `wrangler secret put` creates the Worker, with no route, when it does not exist yet: `pnpm exec wrangler secret put AMP_LOGIN_CLIENT_SECRET --name <ampLogin.name> < /tmp/amp-login-secret`.
3. Add an Access identity provider of type OpenID Connect: client ID `cloudflare-access`, the same client secret, auth URL `https://<loginDomain>/authorize`, token URL `https://<loginDomain>/token`, certificate URL `https://<loginDomain>/jwks.json`, PKCE on, and claims `amp_thread_id`, `amp_user_id` and `amp_project_id` to carry the orb into Access's logs.
4. Add that provider to the login methods of the Access application protecting the router, with an Allow policy that admits only `ampLogin.email`, requires that login method, and has a short session duration of its own, such as one hour. The main application has to list the provider: Access signs a global session into an application only through a login method it lists. With two methods, instant auth turns off there and its users see a picker once their session expires.
5. Add a self-hosted Access application for `<public origin host>/gatekeeper/amplogin/land` alone, with the provider as its only login method, instant auth on, and the same Amp-only policy. Nothing else is served on that path. Optionally, give your own users their instant auth back the same way: an Access application for `<public origin host>/gatekeeper/amplogin/sign-in` alone, with their usual login method only, instant auth on, and their policy. Bookmarked, `https://<public origin host>/gatekeeper/amplogin/sign-in?next=/` signs them in without the picker and sends them on to `next`.
6. Fill in the `ampLogin` block of `deployment.jsonc`, then `pnpm cf-os check` and `pnpm cf-os deploy`.
7. The Amp account is created at its first sign-in, so new signups must be enabled in `/admin` then. They can be turned off again afterwards.

## Revoking

- Stop new logins at once: remove the Amp account's Allow policy from both Access applications, or remove the provider from their login methods.
- End sessions already issued: revoke the Amp account's email in Zero Trust (Users), or with `POST /accounts/<id>/access/organizations/revoke_user`.
- Narrow or end it for good: edit `ampLogin.allow`, or remove the `ampLogin` block, and deploy. Remove the landing's Access application, the policy and the provider from Access separately.
- Rotate the client secret by setting it on both the Worker and the provider.
