# Fastmail Gatekeeper

A Fastmail mailbox and address book for agents and Gadgets, over JMAP: connecting with an API
token, reading, archiving, trashing, marking, filing and folder management, drafts and sending,
new-mail hooks, search connections, contacts and contact groups, observer checks and the folder
picker all work. The
agent API is `src/types.d.ts`. `cf-os` deploys it as the optional Gatekeeper
`fastmail` when `deployment.jsonc` selects it under `gatekeepers`, building it in this workspace
(see `docs/customization.md#optional-gatekeepers`).

## Resources

Two resource types, addressed by Fastmail web app URLs: `contacts`, the address book (see
[Contacts](#contacts)), and `mailbox`:

| URL | Binds |
| --- | --- |
| `https://app.fastmail.com/mail/` or `/mail/Inbox/` | The whole mailbox |
| `https://app.fastmail.com/mail/<folder>/<subfolder>/` | One folder, named by path and resolved once to its stable ID |
| `https://app.fastmail.com/mail/search:<query>/` | The mail a Fastmail search finds, in any folder (see [Search connections](#search-connections)) |
| `https://app.fastmail.com/mail/<folder>/search:<query>/` | The same search within one folder, read as `in:<folder> <query>` |

Fastmail's query string (`?u=...`) and any fragment are ignored. The top-level Inbox can't be bound
on its own (in any case), since its URL stands for the whole mailbox, as Gmail's `#inbox` does.
Fastmail's address bar writes a space in a folder name as `_` (`Outliers_Inbox` for "Outliers
Inbox") and in a search as `+`; a folder name matches as written first, then with each `_` read as a
space. Both search forms are as amcclosky's address bar showed them. A link to an open message
(`<threadId>.<emailId>`) or the composer is refused; those shapes come from third-party Fastmail
tools.

A whole-mailbox connection gets `FastmailMailboxSession`; a folder or search connection gets
`FastmailScopedSession`, which has no folder listing. A folder connection sees only the folder
itself, not the folders inside it. Both follow Gmail's defaults: searches leave out Junk and Trash unless asked for
by folder, and a date alone means midnight UTC. A folder is resolved from its path the first time
a binding is used and kept by ID, so renaming or moving it in Fastmail keeps the binding on it.
Every read is a live JMAP request; nothing is cached.

Every JMAP URL the session names (`apiUrl`, `downloadUrl`, `uploadUrl`) must be HTTPS on a Fastmail host, since
the token goes with each request. A token Fastmail refuses during a read is treated as dead: the
Workshop is told once, and reads ask for a reconnect until one lands.

### Search connections

Gmail's `#search/<q>` binding. JMAP takes no search string (its `text` condition reads `from:alice`
as two words) and Fastmail's JMAP refuses its own extra conditions, so `src/search.ts` parses
Fastmail's search syntax into a tree of standard `Email/query` conditions:

- **Understood:** words, `"phrases"` and `bus*` (passed through, so Fastmail stems and prefixes as
  its search box does); `from:`, `to:` (To, Cc or Bcc, as Fastmail means it), `tonotcc:`, `cc:`,
  `bcc:`, `with:`, `subject:`, `body:`; `in:` by role, path or unique name, `in:<path>/*` and
  `in:*`; `is:` read, unread, flagged/pinned, answered/replied, draft and their opposites, and the
  uppercase forms such as `UNSEEN`; `has:attachment`/`noattachment`; `before:`, `after:` and
  `date:` with a day or `2d`, `1w`, `3m`, `1y` (a leading minus, `-30d`, means the same); the size operators; `keyword:`; `header:`; and
  `AND`, `OR`, `NOT`, `+`, `-` and parentheses. `OR` binds closer than terms side by side.
- **Refused, naming the operator:** `fromin:`, `toin:`, `deliveredto:`, `memo:`, `attached:`,
  `filename:`, `filetype:`, `list:`, `msgid:`, `priority:`, `flag:`, `since:`, `has:memo`,
  `has:userlabels`, `is:muted` and natural-language dates. A query is at most 4,096 bytes.
- **Meaning:** Junk and Trash are left out unless an `in:` (not under `NOT`) names one, or `in:*`
  every folder, as Fastmail's search box does. Dates fall on UTC days, and relative ones are
  worked out at each read. Each folder an `in:` names is found the first time the binding is used
  and kept by ID (`searchFolders` in the facet's storage), so a renamed folder stays in the search.
- **What the connection sees** is decided message by message (`MailboxContext.visible`). A message's
  content never changes in JMAP, only its folders and keywords, so folder, keyword, date, size and
  attachment conditions are tested here, with pending changes folded in, and any word conditions
  left are asked of Fastmail with the search narrowed to the second the message arrived. Up to 50
  messages go in one request. Messages Fastmail's own query of the search returned, untouched by
  anything pending, need no check. So pending changes move mail into and out of a search
  connection exactly, word searches included.
- **A conversation** shows only its messages the search finds, as Gmail's does. `folderIds` shows
  every folder a message is in. Drafts a search connection lists are those started through it.
- **Changes:** archive, trash, read and flag work; filing between folders throws, as on a folder
  connection. A change that takes a message out of the search takes it out of the connection.

## Changing mail

Every change goes through the approval queue as one of the kit's actions (`src/actions.ts`), with
branches adopted: each chat sees only its own pending changes, plus staged ones.

| Kind | Methods | JMAP |
| --- | --- | --- |
| `archive` | `archive` | Inbox (or the bound folder) swapped for the Archive role folder |
| `trash` | `trash` | Trash alone |
| `file` | `moveToFolder`, `addToFolder`, `removeFromFolder` | `mailboxIds` set, or one entry added or removed |
| `markRead`, `flag` | `markRead`/`markUnread`, `flag`/`unflag` | `$seen`, `$flagged` |
| `folderCreate`, `folderRename`, `folderDelete` | on `FastmailMailboxSession` | `Mailbox/set`, deleting with `onDestroyRemoveEmails: false` |
| `send` | `send`, `reply`, `replyAll`, `forward`, `FastmailDraft.send` | `Email/set` in Drafts, then `EmailSubmission/set`, whose `onSuccessUpdateEmail` moves it to Sent |
| `draftCreate`, `draftUpdate`, `draftDelete` | `createDraft`, the `create…Draft` methods, `FastmailDraft` | `Email/set`: a new message per version, the one it replaces destroyed |

Every kind but `send` is auto-approvable. Trash, folder delete and draft delete fall under
upstream's rule 1 but are kept `true` by the maintainer's decision, as upstream keeps Gmail's
trash, label delete and draft delete: Trash keeps mail until it is emptied, only an empty folder is
deleted, which Fastmail enforces too (`mailboxHasEmail`), and a draft was never sent. `send` is
rule 2: it mails people as the user.

- **Fixed targets.** A change names its messages when it is submitted: a conversation's visible
  messages, up to `lastEmailId` when given, less those it would not change. One that changes
  nothing submits nothing.
- **Folder and search connections stay inside.** Archive and trash move mail out of the bound
  folder (or the Inbox, on a search connection); moving or adding mail anywhere else throws, and
  folder management is only on the whole-mailbox session.
- **Created folders** get a provisional ID (`new-folder-<n>`, `ProvisionalIds`) that later actions
  depend on and every method resolves, so it keeps working once Fastmail has the folder. Applying a
  create looks for a folder it made on an earlier attempt first.
- **Fence.** Actions are fenced to the JMAP account pinned at connect, which a reconnect must keep,
  so pending changes survive a reconnect to the same mailbox.
- **Read-only tokens.** A change is refused before submission when the session reports the account
  `isReadOnly`.

## Drafts and sending

`src/outgoing.ts` makes a letter (`src/compose.ts`) from what the caller gave and submits it; the
apply makes it in Fastmail.

- **Who it's from.** `from` must be an identity's address, or fall under a wildcard identity;
  the identity's name, Reply-To and Bcc go with it. Sending needs the token's
  `urn:ietf:params:jmap:submission` scope; without it every send throws before anything is
  submitted, and drafts still work from the mailbox's own address.
- **Replies** go to Reply-To or From, or to the first To of mail the mailbox sent; reply-all adds
  the original To and Cc, less the mailbox's own addresses. They carry `In-Reply-To` and
  `References`, so Fastmail threads them. **Forwards** quote the original inline under a
  forwarded-message header and carry its attachments by blob.
- **Attachments** the caller gives are kept in the binding's facet storage (the kit's
  `ActionFileStore`) until the apply uploads them: 10 MiB a file, 50 MB a message, forwarded ones
  included, which is Fastmail's own limit.
- **Sent IDs.** A send returns its letter's Message-ID. `getEmail` opens it from the pending send
  until Fastmail has it, then Fastmail's message, found by the Message-ID the apply recorded or, if
  that apply didn't live to record it, by a header search. A pending reply shows in its
  conversation's `emails()`.
- **Scheduled sends.** `sendAt` holds the message with the `HOLDUNTIL` envelope parameter, up to
  the account's `maxDelayedSend`; a time within the next minute sends at once.
- **Never sent twice.** `send` is claimed before it applies (`claimBeforeApply`), and any failure
  once Fastmail was asked to send is an unknown outcome, left for the user to decide.
- **Draft IDs.** JMAP messages can't change, so each draft version is a message of its own with a
  Message-ID of its own. A draft keeps one ID throughout: Fastmail's ID of the message it was first
  seen as, or `new-draft-<n>` for one the binding started, mapped to its current message by the
  binding's `Outbox` (`src/outbox.ts`), which also keeps what a message can't carry: the message a
  reply or forward answers, a forward's note, and its attachments' keys. Draft IDs are the binding's
  own, so another binding of the same mailbox sees the draft under Fastmail's ID. A folder
  connection lists only the drafts it started. Saving a draft looks for an earlier attempt's message
  by its Message-ID first.

Reads overlay the session's pending changes on Fastmail's answer: opened messages and
conversations, `folderIds` and the read and flag state, folder names and counts, and listings,
which drop a message a change takes out and serve one a change brings in. A search for words is
the gap: only Fastmail can run it, so a message moved into the searched folder appears once the
move applies. The overlay reports the same `account/<id>` as any read.

Checked against a real Fastmail account with the gatekeeper's own code: folder create, nested
create, rename and delete, flag, read, add, remove, move, archive from a folder connection, and
trash all applied as described. So did a draft with an attachment, saved, edited and sent to the
account's own address, and a reply to it, which Fastmail threaded with it; both were deleted
afterwards. Scheduled sends are checked only against the fake.

## New-mail hooks

`subscribeNewEmails(hook)`, on a session or a conversation, is Gmail's `subscribeNewMessages`. It
binds a `FastmailHookController` (`src/hooks.ts`) through the approval queue, and once the user
enables the hook, each new message reaches the gadget's `receiveEmail({ info, email })`.

- **What counts as new:** a message created in the account after the hook was enabled, arriving
  in the Inbox (whole mailbox), in the bound folder (folder connection), anywhere its search finds
  it (search connection), or in the conversation (conversation hook), including mail a Fastmail
  rule files there on arrival. Mail moved there, or changed to match the search, later is not new.
  Drafts, sent mail, Junk and Trash are never delivered.
- **Search hooks** carry the search and its pinned folders in their registration, so the driver
  tests each new message itself before any firing starts. When only Fastmail can answer (word
  conditions) and it doesn't find the message, the driver also asks whether a search for the
  message's own sender finds it: if so the index has the message and the miss is final; if not,
  the index may lag behind new mail, and the driver asks again after 30 seconds, 2 minutes and 10
  minutes (`recheck:` rows), then gives up.
- **One driver per connection**, `FastmailHookDriver`, named by the account Durable Object's ID,
  reads with that connection's token: `Email/changes` since its cursor, with each created
  message's folders and keywords, in one request. It queues a message only for hooks that watch
  for it, so mail no hook wants never wakes a workspace. Delivery, retries (eight attempts) and
  a day's duplicate suppression are the kit's `HookDeliveryQueue`.
- **The facet decides.** The delivery stub, minted with the facet's `ctx.restore()`, reads the
  message again with the firing's own queue and branch, folds in pending changes, checks the
  connection would list it, reports `account/<jmapAccountId>` and only then calls the hook. What
  the hook changes is filed on the firing's branch, so it belongs to that chat. The kit's
  `HookRegistry` drops the branch `startHook()` returns, so the driver calls the queue itself.
- **Lost history:** if Fastmail answers `cannotCalculateChanges`, the driver starts again from
  now, and mail in the gap is not delivered, as with Gmail's expired history.
- **Disconnecting** drops the connection's hooks and deletes its push subscription. A driver the
  disconnect couldn't reach drops them once it finds the connection gone.

### Polling or push

`FASTMAIL_HOOK_DELIVERY` in `gatekeepers.fastmail.vars` chooses how the driver learns of new mail:

| Value | How | Needs |
| --- | --- | --- |
| `poll` (default) | `Email/changes` every minute while any hook is enabled | Nothing |
| `push` | A JMAP `PushSubscription`: Fastmail posts to `<BASE_URL>/push/<account>/<slot>`, and the driver reads `Email/changes` at once; it also polls hourly for any push lost | A Cloudflare Access **Bypass** policy on `<public origin>/gatekeeper/fastmail/push/*` |

Fastmail doesn't document `PushSubscription`, but supports it, only with Web Push encryption (RFC
8291): it refuses a subscription without keys. The driver makes a P-256 key pair and auth secret
per subscription and decrypts each push (`src/webpush.ts`); a push those keys didn't encrypt is
ignored, and one that decrypts only prompts a poll, since it carries no mail. Fastmail verifies a
subscription by pushing a code, which the driver sends back. Until then, and for an hour, it keeps
polling every minute; a subscription still unverified after an hour, as behind Access with no
Bypass, is deleted and made again, and the driver logs `fastmail.hooks.push.unverified`. Fastmail
sets no expiry; each hourly poll checks the subscription still exists. Switching back to `poll`
deletes it at the next alarm.

Checked against a real Fastmail account: a hook enabled on the whole mailbox received a message
the account sent itself 7 seconds after the send applied, once, with one firing (the Sent copy
started none); both copies were deleted afterwards. Pushes Fastmail encrypted (a verification and
two state changes) decrypted with `src/webpush.ts`. In a production deployment with the Bypass,
connecting made Fastmail verify a subscription at once, and a message the account sent itself
reached an enabled hook about a second after the send, once.

## Contacts

The `contacts` resource, `https://app.fastmail.com/contacts/` (any path under it binds the same),
is the whole address book of the connection's account: every contact and contact group, with no
binding to one group. A connection to it gets `FastmailContactsSession`, served by its own Durable
Object class, `FastmailContactsGatekeeper`, over JMAP Contacts (`urn:ietf:params:jmap:contacts`,
`ContactCard` in Fastmail's JSContact form). Only the token's primary contacts account is read, so
Fastmail's shared address book, which is another account, is left out. A token without the
Contacts scope, or whose contacts are in a different account from its mail, is refused with why
the first time the binding is used.

- **Simplified fields.** A contact shows its name, nicknames, emails, phones, addresses, links,
  one company, department and job title, a birthday, notes and groups. Fastmail's other card
  properties are not shown, and an edit keeps them: a patch replaces only the fields it names,
  and an email, phone or address it keeps by value keeps that entry's labels and other details.
- **A synced copy.** Each binding keeps the account's cards in its Durable Object storage with the
  JMAP state they were read at, and every read first brings it up to date with
  `ContactCard/changes`, reading everything afresh when Fastmail answers
  `cannotCalculateChanges`. So reads see Fastmail as it is now, and search costs no full download.
- **Word-prefix search.** `searchContacts` matches the start of any word in a name, nickname,
  email, phone, company, job title or note, ignoring case and accents, and a phone number by its
  digits run together.
  `findContactsByEmail` matches a whole address.

Changes go through the approval queue as kit actions (`src/contacts-actions.ts`), with branches
adopted, as mail's do:

| Kind | Methods | Auto-approvable |
| --- | --- | --- |
| `contactEdit` | `createContact`, `updateContact` | yes |
| `contactGroupEdit` | `createGroup`, `renameGroup`, `addToGroup`, `removeFromGroup` | yes |
| `contactDelete` | `deleteContact`, `deleteGroup` | no (upstream's rule 1) |

A new contact or group gets a provisional ID (`new-contact-1`, `new-group-1`) that works in every
method until Fastmail assigns its own. A create carries the card's UID, so an apply that is retried
finds the card it already made instead of adding a second. A token with read-only Contacts access
reads, and its changes throw naming the scope to grant. Contacts have no hook.

## Choosing what to connect

A contacts connection has nothing to choose: its configurator
(`src/configurator/fastmail-contacts-configurator-ui.tsx`) shows how many contacts and groups the
account has, or why the token can't reach them, and binds the address book.

The configurator (`src/configurator/fastmail-configurator-ui.tsx`) offers the mailbox or a folder,
or a search. A search is typed as in Fastmail's search box; once typing pauses, the frame shows how
many messages Fastmail finds now, or why the search can't be connected, and a pre-filled search URL
comes back as its query, even one that can't run, for the user to fix. The folder choice is a
picker: all mail at the top, then the folder tree, with Fastmail's own folders first and a search over folder names. The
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
- The token's capabilities are the connection's grant. Sending needs its Email submission scope
  as well, and contacts its Contacts scope; the form says so. Tokens don't expire, and Fastmail has no
  API to revoke one, so disconnecting forgets the token but it keeps working until the user
  deletes it in Fastmail.
- A first connect left unfinished for the kit's connect timeout deletes its account.

Nothing is registered with Fastmail, so the Worker takes no secrets: `deploy-inputs.json` is `[]`,
which replaces the OAuth `CLIENT_ID` and `CLIENT_SECRET` every Gatekeeper is otherwise assumed to
need. `BASE_URL`, the Worker's public base URL, is set by the deploy; `FASTMAIL_HOOK_DELIVERY` (see
[Polling or push](#polling-or-push)) and the PDF settings below are optional. OAuth is
deferred: Fastmail refuses an unregistered `https` redirect URI, so it needs a client ID Fastmail
registers by email.

## Observers

Changes return nothing, so they record no observation. Every read, of mail or contacts, reports
`account/<jmapAccountId>`. The mailbox and address book are private to that Fastmail account, so
both Durable Object classes share one check:
`verifyObserverAccess()` admits only an observer whose own connection's *primary* mail account is
the same ID, asked live with the observer's own token, and refuses any other ID. Reaching the
account as one shared with the observer does not count, since JMAP shares folder by folder. An
observer whose account can't be read (an outage, a dead token) makes the check throw, never deny.
`getHistoricalSubresources()` returns `[]` and `addObserver()`/`removeObserver()` are no-ops, as
upstream's contract for new gatekeepers asks.

## Reading PDFs

`readPdf()` reads an attachment's text with upstream's PDF reader, the one Google's gatekeeper
reads Gmail attachments with (`gatekeeper-google/src/drive-pdf.ts`), imported from that package in
`src/pdf.ts`. Workers AI converts a PDF that has text. A scan's pages, and pages without text in
a PDF that has some, are drawn by upstream's PDF renderer and read by a vision model, billed per
page as the text is read. So the Worker binds `AI` and `PDF_RENDERER`. Selecting Fastmail in
`deployment.jsonc` therefore deploys the renderer too, and the deploy sets `CF_AI_GATEWAY` as it
does for Google's. `PDF_OCR=false` in `gatekeepers.fastmail.vars` turns the model off, and
`PDF_OCR_CALLS` limits its calls in flight, as for Google's.

The attachment is downloaded once to convert it, and again each time the text needs the file to
draw or read its pages. Each later download reads the message again first, so a message deleted
or moved out of a bound folder stops the text, and each is authorized as a read of the account.
The text holds its own approval queue, so it can be read after the session that returned it is
disposed.

Upstream does not export this reader as an API. A pin move that changes it can break this package,
which its type check and tests catch: they run the real renderer and a fake model, as upstream's
Gmail tests do. Its log lines and call counts are labelled as Gmail's
(`gatekeeper.google.gmail.pdf`), since upstream names only its own two sources; the errors an
agent sees name Fastmail.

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
