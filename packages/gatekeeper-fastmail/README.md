# Fastmail Gatekeeper

A read-only Fastmail mailbox for agents and Gadgets, over JMAP: connecting with an API token, the
mailbox session, observer checks and the folder picker all work. The agent API
(`src/types.d.ts`) is still a draft for review. `cf-os` deploys it as the optional Gatekeeper
`fastmail` when `deployment.jsonc` selects it under `gatekeepers`, building it in this workspace
(see `docs/customization.md#optional-gatekeepers`).

## Resources

One resource type, `mailbox`, addressed by Fastmail web app URLs:

| URL | Binds |
| --- | --- |
| `https://app.fastmail.com/mail/` or `/mail/Inbox/` | The whole mailbox |
| `https://app.fastmail.com/mail/<folder>/<subfolder>/` | One folder, named by path and resolved once to its stable ID |

Fastmail's query string (`?u=...`) and any fragment are ignored. The top-level Inbox can't be bound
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

## Choosing what to connect

The configurator (`src/configurator/fastmail-configurator-ui.tsx`) is a folder picker: all mail at
the top, then the folder tree, with Fastmail's own folders first and a search over folder names. The
frame gets the whole tree in one call and trades refs with the gatekeeper, which writes the
resource URL a choice binds and reads a pre-filled URL back. A folder that can't be bound is shown
with why: the top-level Inbox, whose URL stands for the whole mailbox; a name a URL can't hold; or
a folder with a same-named sibling, which a path can't single out. A pre-filled URL for a folder the
account doesn't have selects nothing, never the whole mailbox.

## Connecting

The user creates a JMAP API token in Fastmail (Settings, then Privacy & Security, then Manage API tokens)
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

Nothing is registered with Fastmail, so the Worker takes no secrets: `deploy-inputs.json` is `[]`,
which replaces the OAuth `CLIENT_ID` and `CLIENT_SECRET` every Gatekeeper is otherwise assumed to
need. Its only var, `BASE_URL`, is the Worker's public base URL, which the deploy sets. OAuth is
deferred: Fastmail refuses an unregistered `https` redirect URI, so it needs a client ID Fastmail
registers by email.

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
pnpm --filter gatekeeper-fastmail exec vp run build:configurator
pnpm --filter gatekeeper-fastmail exec tsc --noEmit
pnpm --filter gatekeeper-fastmail exec vitest run
pnpm --filter gatekeeper-fastmail exec wrangler deploy --dry-run
```

`build` and `test` run `build:configurator` first (upstream's builder, through
`@gadgets/scripts`), which writes the frame to `src/generated/`, untracked; run
`pnpm exec vp run build:configurator` here before a lone `tsc`, `vitest` or `wrangler` call.
Vitest refuses to start if `src/types.txt` is no longer a symlink to `src/types.d.ts`. After
changing `wrangler.jsonc`, rerun `pnpm exec wrangler types` here and point `mainModule` in
`worker-configuration.d.ts` back at `./src/index`.

The bundle is minified, as upstream's are, and must hold no character above U+00FF: V8 stores a
Worker's whole source two bytes per character otherwise. `__tests__/resources.test.ts` holds the
agent types to Latin-1; keep user-facing strings ASCII too.
