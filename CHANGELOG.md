# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-11

### Added

- Waiting for new messages ([ADR 0005](docs/adr/0005-watching-for-new-messages.md)), so an agent can wait for a
  reply, credentials or a mention and react when it arrives:
  - the `wait_for_messages` tool blocks until matching messages arrive (filters: rooms, authors, thread, text,
    mentions; `since` for answers that came earlier) and returns a `cursor` to continue without missing or
    repeating anything; it sends progress notifications while waiting and can be cancelled;
  - `rc-mcp watch` prints one line per new message (`--json` lines carry the cursor), for scripts and Claude
    Code's Monitor tool; `--count`, `--timeout` (exit status 3 when nothing arrived) and `--cursor`;
  - `rc-mcp serve --channel` pushes new messages into a running Claude Code session through Claude Code channels
    (research preview). It requires `--channel-from` (or `--channel-allow-any-sender`) and also takes
    `--channel-room`, `--channel-mentions-me` and `--channel-contains`.

  It polls with read-only calls Rocket.Chat already allowed: an idle check is one `rooms.get?updatedSince=`
  request, a room with news adds one `chat.syncMessages`. New messages are recorded in the index
  (`message_events`), so one indexed by another command or process is still delivered.

- Every MCP tool is now also a CLI command, so agents with a shell can read Rocket.Chat without an MCP connection:
  `rc-mcp rooms`, `messages`, `thread`, `message`, `file` and `user`, next to the existing `search` and `sync`.
  They take the same options as the tools. Their default output is compact text: every message line carries its
  `id=`, times are UTC, and when there is more to read the exact follow-up command is printed (for example
  `older: rc-mcp messages <room> --before <cursor>`). `--json` prints exactly what the MCP tool returns. Errors
  go to stderr as `rc-mcp: <message> [<code>]` with a hint that names CLI commands, not tools.
- `rc-mcp search` takes `-t, --thread <id|url>` and `--server` / `--no-server` (`thread_id` and
  `include_server_search` of the tool).
- `rc-mcp file` prints a text attachment byte for byte (so it can be redirected), saves other files to the
  private files directory like `get_file`, or writes the decrypted file to `-o <path>` (mode 0600). In ephemeral
  mode it never saves: a file that isn't text within `--max-inline-bytes` needs `-o` (`output-required`), and the
  download stops as soon as it is larger.
- An unknown command (`rc-mcp room`, also with options after it) or option is reported, with the closest command,
  instead of being passed to `serve`.
- Output cut short by the reader (`rc-mcp … | head`) ends the command quietly with exit code 0 instead of an
  EPIPE error.
- A Claude Code skill, `skills/rocketchat/SKILL.md`, that teaches Claude to use the CLI. It ships in the npm package.

### Changed

- The index schema is now version 2 (adds `message_events`); it is migrated on first use. Older rc-mcp versions
  refuse a version 2 index (`rc-mcp purge` and re-sync).
- Messages fetched in one sync batch are stored oldest first.

- The time of the last room-list refresh and of the last sync of all rooms is stored in the index instead of in
  memory. Consecutive CLI commands and a running `rc-mcp serve` share it, so they no longer each refresh the room
  list or re-sync all rooms, which used up Rocket.Chat's rate limit. A sync of all rooms also counts as a
  room-list refresh. A process that has refreshed the room list itself keeps its own schedule, so a long-running
  server still reloads its room keys. Timestamps in the future are ignored.
- `rc-mcp` errors include the error code (`rc-mcp: <message> [<code>]`), and their messages and hints name CLI
  commands and options.
- `rc-mcp search` text output shows each result's room, author, `id=` and thread facts on one line.
- `get_file` sets a saved file to mode 0600 also when a file of that name already existed.

- The ground-truth run takes about a minute and a half instead of ten and records what the real client shows for
  every message in the room, not only those it reached by scrolling up: the fixture generator walks the virtualized
  message list from the top instead of searching upwards with a timeout per message. It records a quote's own text
  rather than the quoted message's.

## [0.2.0] - 2026-11-03

### Changed

- File downloads are no longer capped at 50 MiB. The download timeout is now an inactivity timeout (no data for
  four times the request timeout, 80 s in `serve`) instead of a limit on the total time, so large files on slow
  links complete.
- `get_file` stops a download early only where the file could not be used: above 10 MiB in ephemeral mode (as
  before, `file-too-large`), and above 2 GiB − 1 byte for encrypted files (`file-too-large`), the most Node's
  WebCrypto decrypts in one operation. Saved files are written in slices, so unencrypted files above 2 GiB work.
- A cancelled `get_file` call aborts its download instead of finishing it in the background.
- Development: Biome 2.6.2. Dependabot no longer proposes `@types/node` major versions, which must match the oldest
  supported Node release (24).

### Fixed

- A file download that stalls is reported as `rocketchat-timeout`, and a connection lost in the middle of one as
  `rocketchat-network`; both used to surface as `internal-error` (or `rocketchat-network` for a stall before the
  response headers).
- The compose test stack starts on Linux 6.19+ hosts, such as current GitHub runners, where MongoDB 8.0 refused to
  start while tcmalloc's per-CPU caches were active (SERVER-121912). It now uses the `8.0-ubi9` image with
  `GLIBC_TUNABLES=glibc.pthread.rseq=1`.
- The ground-truth run no longer fails intermittently after the room-key reset. The fixture generator waits until
  alice's and bob's clients hold the new key (shown by decrypting a message sent under it), reloads a page whose
  history the client left pending, and records only what a client that has converged renders; every such reload
  is logged as a fallback. Committed fixtures are unchanged.

## [0.1.0] - 2026-10-15

First release: a read-only MCP server (stdio) and CLI, `rc-mcp`, that lets Claude Code browse and search a
Rocket.Chat workspace, including end-to-end encrypted rooms, decrypting locally with the user's own keys. Tested
against Rocket.Chat 8.9.0.

### Added

#### E2EE codecs

- WebCrypto port of the Rocket.Chat 8.9.0 client's E2EE code (`apps/meteor/client/lib/e2ee`), decrypt side only,
  with versioned codecs so new formats are additive.
- Stored private key formats v1 (`$binary`, AES-CBC, 1000 PBKDF2 iterations, user id as salt) and v2 (AES-GCM,
  100000 iterations, `v2:<userId>:<uuid>` salt). Password and salt bytes are Latin-1, as in the official client;
  passwords with characters above U+00FF are rejected with `unsupported-password`.
- Room keys unwrapped with RSA-OAEP-SHA256 from `E2EKey`, `oldRoomKeys` and `E2ESuggestedKey` (A256GCM and legacy
  A128CBC). Key selection follows the client: the `oldRoomKeys` entry whose id matches the message's key id, else the
  current key, so messages from before a room-key reset stay readable.
- `suggestedOldRoomKeys` are used when only a suggested key is present and the subscription has no `oldRoomKeys` of
  its own, mirroring the server's accept rule, so history from before a reset is readable in the `suggested` state.
- Message content `rc.v2.aes-sha2` (AES-GCM-256), `rc.v1.aes-sha2` (AES-CBC-128) and the legacy bare-string `msg`;
  quotes, attachments and file metadata from the encrypted EJSON payload. As in the client, a legacy bare-string
  payload contributes only its text, `removed-file` attachments on the server copy stay removed, and invalid UTF-8
  is decoded with U+FFFD instead of failing.
- Encrypted uploads: AES-CTR-256 decryption with the per-file key from the message (or, for E2EE file messages
  without encrypted content, from the room's upload record) and SHA-256 verification of the plaintext.
- Suggested room keys are used in memory only and never accepted on the server.
- Explicit failure reasons instead of dropped messages: `no-e2ee-password`, `no-user-keys`, `wrong-password`,
  `unsupported-password`, `no-room-key`, `room-key-missing`, `room-key-undecryptable`, `unsupported-algorithm`,
  `malformed-payload`, `decryption-failed`, `invalid-plaintext`, `file-key-missing`, `file-hash-mismatch`.

#### REST client

- Personal access token authentication and a strictly read-only client: GET requests to an explicit allowlist of
  endpoints plus authenticated file downloads, with no generic request method.
- Known dangerous endpoints documented and refused: `logout` (revokes the calling token, PATs included),
  `chat.ignoreUser`, `im.history` / `dm.history` / `im.messages` (can create a DM) and `e2e.acceptSuggestedGroupKey`.
- zod validation of every response, pagination helpers, per-request timeouts and typed errors.
- Rate-limit handling: `X-RateLimit-Remaining` / `X-RateLimit-Reset` tracking, 429 retries after the reset (backoff
  with jitter when no reset is given), and requests serialised per route.
- Two client profiles: the CLI waits patiently (30 s timeout, 5 retries, rate-limit waits up to 120 s), while
  `rc-mcp serve` uses 20 s, 2 retries and at most 45 s so tool calls don't stall.
- File downloads are capped at 50 MiB and follow up to 4 redirects; redirects to another origin get no credentials.

#### Index and sync

- Local index on `node:sqlite` with FTS5 (`unicode61 remove_diacritics 2`): AND search, prefix matching, accent
  folding, highlighted snippets. No native dependencies.
- Per-room sync: backfill through `rooms.history`; incremental updates and deletions through one unpaginated
  `chat.syncMessages?lastUpdate=…` call per room, with a watermark 5 s behind the server's `Date` header, 1 ms
  cursor overlap and idempotent upserts. Rooms whose watermark is older than 29 days are fully resynced, because
  Rocket.Chat purges its deleted-message trash after 30 days. Messages with `t: 'rm'` count as deleted.
- A sync of all rooms skips rooms whose server-side `_updatedAt` has not moved since the last sync.
- Messages that cannot be decrypted yet are retried locally, without REST calls, when the room's keys change.
- Private storage: 0700 data directory, 0600 database, umask 077 for SQLite's WAL/SHM files; `RC_MCP_EPHEMERAL=1`
  keeps the index in memory. Keys and passwords are never written to disk.

#### MCP server

- stdio MCP server with read-only tools, all annotated `readOnlyHint: true` and `destructiveHint: false`:
  `list_rooms`, `get_messages`, `get_thread`, `get_message`, `search`, `sync`, `get_file` and `get_user`.
- `get_messages` serves only the part of a room's history that is indexed without gaps and backfills older
  history on demand while paging back.
- Date arguments are validated, normalised to UTC and rejected with `invalid-argument` when invalid. `after` is
  inclusive and `before` exclusive; a date without a time means midnight UTC.
- `get_message` and `get_thread` accept pasted permalinks (`?msg=<id>`) and thread URLs (`/thread/<id>`), and any
  id-like message id, including ids of imported messages. Quotes are resolved into the quoted messages, each
  formatted with its own room.
- `get_thread` returns `total_replies`, `returned` and `truncated`, and fetches missing replies with
  `chat.getThreadMessages`, also for threads in rooms that are not indexed.
- `search` merges Rocket.Chat's server-side `chat.search` results for unencrypted rooms: by default only when
  `rooms` is given, otherwise with `include_server_search: true`. Server hits get the same author, date and thread
  filters; results are capped at `limit` (`more_available` when there were more); a rate-limited server search is
  skipped after 2 s with a note.
- `sync` backfills at most 2000 messages per room per call by default (`max_messages`) and reports `failed_rooms`.
- `get_file` returns text-like files up to `max_inline_bytes` (default 256 KiB) as text and images up to 4 MiB as
  MCP image content. Other files are saved with mode 0600 to `<dataDir>/files`, or, in ephemeral mode, returned
  inline as an MCP embedded resource (up to 10 MiB, else `file-too-large`).
- When Rocket.Chat is unreachable (network error, timeout, 5xx, 401 or 429) and the index has data, `list_rooms`,
  `get_messages`, `get_thread`, `get_message` (for indexed messages) and `search` answer from the index with a
  `notes` entry, and skip network work for 30 s after a failure. `list_rooms` reports `e2ee: "unknown (offline)"`
  when the keys cannot be fetched.
- Room resources at `rocketchat://room/{rid}` (Markdown transcript of the 50 most recent top-level messages).
- Structured errors (`{"error": {"code", "message", "hint"}}`) that never contain secrets, with hints for an
  unreachable server and for a PAT revoked by an account E2E key reset.

#### CLI

- `rc-mcp serve` (default), `doctor [--json]`, `sync [room] [--full] [--max-messages n] [--json]`,
  `search <query...>` with room, author and date filters, `export <room>` to Markdown (room or thread) and
  `purge [-y]`.
- `doctor` checks configuration, server reachability, the token, E2EE key state and which encrypted rooms are
  unreadable, and why. It exits with 1 only when a check fails; warnings don't change the exit code.
- `sync` backfills each room's whole history unless `--max-messages` is given, and exits with 1 when a room failed.
  Numeric options must be positive integers.
- `export --thread` must name a thread of the given room; `export -o` writes the file with mode 0600.
- `purge` deletes the index (`index.sqlite` with its `-wal` / `-shm` files) and the saved-files directory, and also
  works while `RC_MCP_EPHEMERAL` is set.
- Configuration from environment variables (`RC_URL`, `RC_USER_ID`, `RC_AUTH_TOKEN`, `RC_E2EE_PASSWORD`,
  `RC_MCP_DATA_DIR`, `RC_MCP_LOG_LEVEL`, `RC_MCP_EPHEMERAL`) or a JSON config file (`RC_MCP_CONFIG`) that must not be
  accessible by group or others.
- JSON-lines logging to stderr only, with secrets scrubbed by field name and by value.

#### Tests

- Unit layer (offline, 139 tests in 9 files): decryption of committed fixtures produced by the real Rocket.Chat 8.9.0
  web client and of Rocket.Chat's own legacy test vectors, failure modes on damaged fixtures, index and sync against
  a fake server serving the captures, MCP tools over an in-memory transport, and a stdout guard that spawns
  `rc-mcp serve`.
- Integration layer (21 tests in 3 files) against a disposable Docker/Podman compose stack (Rocket.Chat 8.9.0,
  MongoDB 8.0), as alice, bob, carol and the admin `rcadmin`, after a recorded ground-truth run: REST pagination,
  sync, downloads, a real `rc-mcp serve` over stdio, and the real REST rate limiter.
- Ground-truth layer: Playwright drives the real web client through E2EE setup, encrypted group and DM messages,
  threads, edits, quotes, uploads and a room-key reset, and the fresh capture is decrypted and compared with what
  was typed and what the client rendered.
- No test encrypts with our own code to prove compatibility.
- mise tasks for setup, development, checks (`check` runs lint, typecheck and the unit tests), the compose stack
  (with rootless Podman support) and fixture generation.

#### Documentation

- README; `docs/architecture.md`; ADRs 0001 (architecture and key decisions), 0002 (`node:sqlite`), 0003
  (ground-truth testing) and 0004 (read-only REST surface and suggested keys); E2EE protocol notes
  (`docs/e2ee-protocol.md`); CONTRIBUTING, SECURITY, CODE_OF_CONDUCT and CLAUDE.md for agentic contributors;
  `.env.example` and `.mcp.json.example` templates; GitHub issue and pull request templates.

### Security

- Ephemeral mode (`RC_MCP_EPHEMERAL=1`) writes nothing to disk: neither the index nor decrypted attachments, which
  `get_file` returns inline instead.
- `RC_MCP_DATA_DIR` / `dataDir` must be an absolute path (a leading `~` is expanded), so the plaintext index cannot
  land in whatever directory the MCP client started the server in.
- `rc-mcp purge` removes `<dataDir>/files` only when it contains rc-mcp's marker file (`.rc-mcp-files`), so an
  unrelated `files` directory is never deleted.
- `get_file` accepts only `file_id`s matching `[A-Za-z0-9_-]{1,64}`, sanitises the names of saved files, and never
  downloads a file it cannot tie to a message or to a room's upload list.
- `rc-mcp export -o` sets mode 0600 on the output file, also when the file already existed.
- Deleted messages: a message the server reports as hidden (`_hidden`) is returned as `message-deleted`. Deletions
  that Rocket.Chat hides without reporting them (`Message_KeepHistory` on, `Message_ShowDeletedStatus` off) stay in
  the local index until `rc-mcp sync <room> --full`; this limitation is documented in the README and SECURITY.md.

[Unreleased]: https://github.com/alien2003/rocketchat-e2ee-mcp/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/alien2003/rocketchat-e2ee-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/alien2003/rocketchat-e2ee-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/alien2003/rocketchat-e2ee-mcp/releases/tag/v0.1.0
