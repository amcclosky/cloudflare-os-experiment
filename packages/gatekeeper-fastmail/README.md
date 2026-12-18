# Fastmail Gatekeeper

A read-only Fastmail mailbox for agents and Gadgets, over JMAP. **Scaffold, not usable yet:** the
agent API (`src/types.d.ts`) is a draft for review, and connecting, sessions and observer checks
refuse until they are built. `cf-os` does not deploy this package; it is wired in like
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
by folder, and attachments offer `readPdf()`, which needs the PDF reader Google's gatekeeper keeps
to itself today to be shared first.

## Connecting

The user creates a JMAP API token in Fastmail (Settings → Privacy & Security → Manage API tokens)
and pastes it into a connect form, following the kit's "A pasted key instead of OAuth" recipe in
`gatekeeper-kit/USAGE.md`. Nothing is registered with Fastmail, so the Worker takes no secrets or
vars. API tokens are not offered on Fastmail's Basic plan. OAuth is deferred: Fastmail refuses an
unregistered `https` redirect URI, so it needs a client ID Fastmail registers by email.

## Observers

Every read reports `account/<jmapAccountId>`. The mailbox is private to that Fastmail account, so
`verifyObserverAccess()` admits only an observer whose own connection's *primary* mail account is
the same ID, and refuses any other ID. Reaching the account as one shared with the observer does
not count, since JMAP shares folder by folder; binding a folder of a shared account is refused. Until that check is built it throws, so nothing is admitted.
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
