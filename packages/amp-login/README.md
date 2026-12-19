# amp-login

Lets an Amp orb sign in to the deployment as a dedicated Amp account, for checking changes against production, without any long-lived secret on the Amp side. The orb proves who it is with an [Amp workload identity token](https://ampcode.com/docs/orbs/handling-secrets#oidc). Cloudflare Access issues the session, so the Workshop needs no code change and trusts nothing new: it verifies an ordinary Access token for the Amp account's email.

```sh
export AMP_LOGIN_ORIGIN=https://amp-login.example.com

# A one-time URL for a browser, good for two minutes:
node packages/amp-login/bin/amp-login.ts url --next /

# An Access token for API calls. It lasts as long as the Access application's session duration:
CF_ACCESS_TOKEN=$(node packages/amp-login/bin/amp-login.ts token) \
  curl -H "cf-access-token: $CF_ACCESS_TOKEN" https://os-amp.example.com/api/version
```

## How it works

1. The orb runs `amp orb id-token --audience <bridge origin> --ttl-seconds 300` and POSTs it to `/exchange`. The bridge checks the RS256 signature against Amp's JWKS, the issuer, the audience, an expiry no more than five minutes after issue, `token_use: exchanged`, that the thread cannot be steered by anyone but its owner, and that its workspace and project (and user, when the rule names users) are in `ampLogin.allow`. Each token's `jti` is accepted once. The answer is a login URL holding a random ticket.
2. `GET /start?ticket=…` spends the ticket, sets a two-minute cookie on the bridge's hostname, and redirects to `ampLogin.routerDomain`.
3. The Access application on that hostname has the bridge as its only login method, with instant auth, so Access sends the browser to `/authorize`. The bridge spends the cookie and redirects to the team's callback with a one-minute code.
4. Access's servers POST the code and the client secret to `/token`. The bridge returns an ID token for `ampLogin.email`, with the orb's thread, user and project as extra claims, signed by a key its Durable Object generated and never exports. Access then signs the account in.

Without a cookie from a fresh ticket, `/authorize` refuses, so the Access application cannot be entered any other way. Every record is single use, held in one Durable Object, and taken atomically.

## What the Amp account can reach

It is an ordinary, non-administrator Cloudflare OS user. It sees what it creates and what is shared with it. It cannot open `/admin`, and on a deployment the `cf-os api` CLI refuses it, because the Workshop limits the CLI to administrators. Its Gatekeeper connections are its own: connecting one, such as a test Fastmail account, gives it that account's data and nothing of anyone else's.

The main hostname is unaffected. Its Access application keeps its own login methods and policy, and the Amp account's email is not on that policy, so the account's session works only on `routerDomain`.

## Setup

1. Pick the two hostnames, in an active zone of the account, and the Amp account's email. Then generate a client secret and keep it out of the terminal history and the thread, for example `openssl rand -hex 32 > /tmp/amp-login-secret`.
2. Set it on the bridge Worker before the first deploy. `wrangler secret put` creates the Worker, with no route, when it does not exist yet: `pnpm exec wrangler secret put AMP_LOGIN_CLIENT_SECRET --name <ampLogin.name> < /tmp/amp-login-secret`.
3. Add an Access identity provider of type OpenID Connect: client ID `cloudflare-access`, the same client secret, auth URL `https://<loginDomain>/authorize`, token URL `https://<loginDomain>/token`, certificate URL `https://<loginDomain>/jwks.json`, PKCE on, and claims `amp_thread_id`, `amp_user_id` and `amp_project_id` to carry the orb into Access's logs.
4. Add a self-hosted Access application for `routerDomain` with that provider as its only login method, instant auth on, a short session duration such as one hour, and one Allow policy that admits only `ampLogin.email` and requires that login method. Copy its AUD tag into `ampLogin.audience`.
5. Fill in the `ampLogin` block of `deployment.jsonc`, then `pnpm cf-os check` and `pnpm cf-os deploy`.
6. The Amp account is created at its first sign-in, so new signups must be enabled in `/admin` then. They can be turned off again afterwards.

Create the Access application before the deploy adds `routerDomain` to the router, so the hostname is never served without Access.

## Revoking

- Stop new logins at once: remove the Allow policy from the Amp Access application, or remove the provider from it.
- End sessions already issued: revoke the Amp account's email in Zero Trust (Users), or with `POST /accounts/<id>/access/organizations/revoke_user`.
- Narrow or end it for good: edit `ampLogin.allow`, or remove the `ampLogin` block, and deploy. Delete the Access application and provider separately.
- Rotate the client secret by setting it on both the Worker and the provider.
