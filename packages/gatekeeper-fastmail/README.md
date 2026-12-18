# Fastmail Gatekeeper

A read-only Fastmail mailbox for agents and Gadgets, over JMAP. **Not offered yet:** connecting,
the mailbox session and observer checks work, but the resource configurator isn't built, so the
vendor lists no resources and the Workshop doesn't offer Fastmail. The agent API
(`src/types.d.ts`) is still a draft for review. `cf-os` does not deploy this package; it is wired in like
`packages/custom-gatekeeper` once it works.

## Resources

One resource type, `mailbox`, addressed by Fastmail web app URLs:

| URL | Binds |
| --- | --- |
| `https://app.fastmail.com/mail/` or `/mail/Inbox/` | The whole mailbox |
| `https://app.fastmail.com/mail/<folder>/<subfolder>/` | One folder, named by path and resolved once to its stable ID |

Fastmail's query string (`?u=…`) and any fragment are ignored. The top-level Inbox can't be bound
on its own (in any case), since its URL stands for the whole mailbox, as Gmail's `#inbox` does. A
link to an open message (`<threadId>.<emailId>`), the composer or a search is refused. Those shapes
come from third-party Fastmail tools; whether every URL Fastmail shows, nested folders included,
has this form is not yet checked against a real account.

A whole-mailbox connection gets `FastmailMailboxSession`; a folder connection gets
`FastmailScopedSession`, which has no folder listing and sees only the folder itself, not the
folders inside it. Both follow Gmail's defaults: searches leave out Junk and Trash unless asked for
by folder, and a date alone means midnight UTC. A folder is resolved from its path the first time
a binding is used and kept by ID, so renaming or moving it in Fastmail keeps the binding on it.
Every read is a live JMAP request; nothing is cached. `readPdf()` throws until the PDF reader
Google's gatekeeper keeps to itself today is shared.

Every JMAP URL the session names (`apiUrl`, `downloadUrl`) must be HTTPS on a Fastmail host, since
the token goes with each request. A token Fastmail refuses during a read is treated as dead: the
Workshop is told once, and reads ask for a reconnect until one lands.

## Connecting

The user creates a JMAP API token in Fastmail (Settings → Privacy & Security → Manage API tokens)
and pastes it into a connect form, following the kit's "A pasted key instead of OAuth" recipe in
`gatekeeper-kit/USAGE.md`. API tokens are not offered on Fastmail's Basic plan.

- The connect link (`<BASE_URL>/<account>/<nonce>`) opens the form once. The form posts to
  `<BASE_URL>/<account>/token`, from the deployment's own origin only.
- The token is checked by reading Fastmail's JMAP session with it before the attempt is spent. A
  token Fastmail refuses, or one without the Email scope (no `urn:ietf:params:jmap:mail`), shows
  the form again with why; an outage shows an error and leaves the form usable.
- A connection pins the token's primary mail account. A reconnect must paste a token for that same
  account, and its token is staged until the Workshop calls `commitReconnect()`.
- The token's capabilities are the connection's grant. Tokens don't expire, and Fastmail has no
  API to revoke one, so disconnecting forgets the token but it keeps working until the user
  deletes it in Fastmail.
- A first connect left unfinished for the kit's connect timeout deletes its account.

Nothing is registered with Fastmail, so the Worker takes no secrets. Its only var, `BASE_URL`, is
the Worker's public base URL, which the deploy sets. OAuth is deferred: Fastmail refuses an
unregistered `https` redirect URI, so it needs a client ID Fastmail registers by email.

## Observers

Every read reports `account/<jmapAccountId>`. The mailbox is private to that Fastmail account, so
`verifyObserverAccess()` admits only an observer whose own connection's *primary* mail account is
the same ID, asked live with the observer's own token, and refuses any other ID. Reaching the
account as one shared with the observer does not count, since JMAP shares folder by folder. An
observer whose account can't be read (an outage, a dead token) makes the check throw, never deny.
`getHistoricalSubresources()` returns `[]` and `addObserver()`/`removeObserver()` are no-ops, as
upstream's contract for new gatekeepers asks.

## Check

```sh
pnpm --filter gatekeeper-fastmail exec tsc --noEmit
pnpm --filter gatekeeper-fastmail exec vitest run
pnpm --filter gatekeeper-fastmail exec wrangler deploy --dry-run
```

Vitest refuses to start if `src/types.txt` is no longer a symlink to `src/types.d.ts`. After
changing `wrangler.jsonc`, rerun `pnpm exec wrangler types` here and point `mainModule` in
`worker-configuration.d.ts` back at `./src/index`.
