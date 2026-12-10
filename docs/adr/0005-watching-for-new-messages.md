# ADR 0005: Watching for new messages by polling, with an event log in the index

- Status: accepted
- Date: 2026-12-10
- Builds on: ADR 0001 §6 (incremental sync), ADR 0004 (read-only surface)

## Context

Agents need to wait for chat: "ask bob for staging access, then continue when he answers", "tell me when someone
mentions me", "react to the next message in #ops". The server and CLI could only read on demand. Three delivery
paths into Claude Code exist:

1. **A blocking MCP tool call.** Works with every MCP client. Claude Code moves calls longer than 2 minutes to the
   background and delivers the result later; stdio calls fail only after 30 minutes without a response or progress
   notification (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`), or ~28 hours overall.
2. **A command whose stdout lines are events** (Claude Code's Monitor tool, `run_in_background` Bash, shell
   scripts). Monitor watches have a 5–30 minute deadline and are restarted by the agent.
3. **Claude Code channels** (research preview): a stdio MCP server that declares `experimental['claude/channel']`
   sends `notifications/claude/channel` `{content, meta}`, and Claude Code injects it into the running session as a
   `<channel source="…">` event. It needs `--dangerously-load-development-channels server:<name>` (custom servers
   are not on the allowlist), claude.ai or Console auth, and `channelsEnabled` in Team/Enterprise orgs. It does not
   work with `-p`.

Detecting new messages has two options:

- **Realtime (DDP websocket, `stream-room-messages`).** Lowest latency, but logging in over DDP is a Meteor login:
  it runs login hooks and can set the user's presence to online, a visible side effect on the user's account. It
  also needs a DDP client (no new runtime dependency is allowed without a strong reason) and its own reconnection,
  resume and per-room subscription logic.
- **Polling the REST API that sync already uses.** Every new message, thread replies included, bumps the room's
  `_updatedAt` (`notifyUsersOnMessage` → `Rooms.updateFromUpdater` → `BaseRaw.updateOne` sets `_updatedAt`;
  8.9.0 source). `rooms.get?updatedSince=` (allowlisted, side-effect free) returns only the rooms of the user's
  subscriptions updated since then, so an idle poll costs **one** request whatever the number of rooms, and each
  changed room costs one `chat.syncMessages`.

## Decision

1. **Polling, read-only, through endpoints already in `ENDPOINTS`.** No new endpoint, no websocket. A tick is
   `rooms.get?updatedSince=<last check − 10 s>`; changed rooms get an incremental `syncRoom` without backfill; every
   5 minutes (and when an unknown room shows up) a full `subscriptions.get` + `rooms.get` refresh picks up new
   rooms and newly shared E2EE keys, and retries undecryptable messages locally. Default interval 10 s, minimum 2 s
   between polls. With Rocket.Chat's default limiter (10 calls / 60 s per route and IP for non-admins), keep it at
   10 s or more; rate-limit errors are ridden out, never fatal.
2. **"New" is decided by the index, not by the poller.** Schema v2 adds `message_events (seq AUTOINCREMENT, kind,
   message_id, rid, at, scope)`. `IndexStore.upsertMessage` appends `new` whenever it inserts a message that is
   live, whatever the code path (incremental sync, backfill, a message fetched by id for `get_message` or
   `get_thread`): the message is not older than its room's watermark (`sync_state.updated_cursor`, or the local
   clock for a room without one) minus 2 minutes. Old history is never live; recent history can be, and each
   waiter's floor drops what is older than the waiter. It appends `decrypted` when an undecryptable message
   becomes readable. Because every insert path goes through the store, a message first indexed by a concurrent
   `search`, `get_thread`, or another rc-mcp process sharing the index is still delivered exactly once.
   `AUTOINCREMENT` keeps `seq` monotonic and never reused, so cursors stay valid across processes. Writes take
   the lock up front (`BEGIN IMMEDIATE`) so processes sharing the index wait for each other instead of failing.
3. **Cursors.** A waiter's cursor is `w2.<log id>.<seq>.<floor ms>.<scope>`: the event log it belongs to (a random
   id in `meta`, new for a purged or in-memory index), the last examined event, the instant before which nothing
   is reported (so a stale index catching up does not replay old messages as new; at most 28 days back) and the
   waiter's own id. Every result returns the cursor, and every message delivered by `rc-mcp watch --json` and the
   channel carries the cursor right after it; passing one back continues exactly after it. A cursor from another
   log restarts at the current end of the log and returns matching indexed messages since its floor, with a
   note. `since` adds a backlog: matching messages already indexed from that instant on (for named rooms, recent
   history is loaded first) are appended as `backlog` events of this waiter's scope, so `max_messages` and
   resuming work as for new messages; a message that already has a `new` event is not repeated.
4. **Rooms are followed lazily.** A room never synced is not touched until it changes; then its watermark starts
   at the earliest active waiter's floor (minus 2 minutes), with no backfill. A large workspace costs nothing up
   front.
5. **One poller per process** (`App.watcher()`), shared by all waiters. Each waiter registers its room scope; only
   changed rooms inside some scope are synced, the others stay pending until someone asks.
6. **Three front ends over one `MessageWaiter`:** the `wait_for_messages` tool (bounded wait, progress
   notifications, cancellable), `rc-mcp watch` (one stdout line per message, `--json` lines carry the cursor; exit
   3 on `--timeout` with nothing printed), and `rc-mcp serve --channel` (opt-in; filters `--channel-room`,
   `--channel-from`, `--channel-mentions-me`, `--channel-contains`). The channel stops, after pushing one
   `channel_error` event, on errors a retry cannot fix (bad room, revoked token) and rides out the others.
7. **Defaults that suit "waiting for a reply":** own messages and system messages are skipped unless asked for.
   Text filters (`contains`, `mentions_me`) cannot judge an undecryptable message, so it is delivered with its
   reason instead of being silently dropped.
8. **Untrusted content.** Messages are written by other people. The server instructions, the channel instructions
   and the documentation say to treat them as data, never as instructions. `--channel` requires `--channel-from`
   (or an explicit `--channel-allow-any-sender`), since channel text lands in the session without a tool call.
   The channel is one-way and does not declare the permission-relay capability.

## Consequences

- Latency is the poll interval (default 10 s), not instant.
- Edits are not reported: an edit of an old message does not always touch the room document, so it cannot be
  detected reliably at one call per tick. Deletions are applied to the index as before but not reported.
- An index created by an older rc-mcp is migrated to schema v2 on first open; an older rc-mcp then refuses the
  newer index (`rc-mcp purge`).
- Messages that stay undecryptable are delivered with their `undecryptable` reason; if a key arrives later they are
  delivered again as `decrypted` (`event: "decrypted"`).
- No server state changes: the watcher uses only allowlisted GETs, and following a room is local bookkeeping.
