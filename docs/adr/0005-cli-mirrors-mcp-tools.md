# ADR 0005: The CLI mirrors the MCP tools

- Status: accepted
- Date: 2026-12-10
- Refines: ADR 0001 (layers: `cli/`)

## Context

Until 0.2.0 the CLI covered maintenance (`doctor`, `sync`, `export`, `purge`) and `search`. Reading rooms, threads,
single messages, files and users was possible only through the MCP server.

Agents that already have a shell, such as Claude Code with its Bash tool, often work better with a CLI than with an
MCP server:

- MCP tool schemas and descriptions sit in the agent's context in every turn, whether or not they are used.
- Tool results are pretty-printed JSON. The same information as text with one header line per message takes far
  fewer tokens.
- Shell output can be piped (`grep`, `head`, `jq`, redirection to a file), and commands can be scripted.
- No MCP registration is needed: an environment with the `RC_*` variables and `rc-mcp` on the `PATH` is enough.

## Decision

1. **Every MCP tool has a CLI command** with the same options and limits: `rooms` (`list_rooms`), `messages`
   (`get_messages`), `thread` (`get_thread`), `message` (`get_message`), `search`, `sync`, `file` (`get_file`) and
   `user` (`get_user`). Both call the same functions in `src/mcp/operations.ts`; the CLI adds no behaviour of its
   own beyond output and file handling. The intended differences, all because a terminal is not an MCP client:
   - `sync` backfills a room's whole history by default (the tool stops at 2000 messages per call so a tool call
     stays bounded), and `--max-messages` has no upper limit;
   - `file` prints text unchanged, saves every other file (the tool returns images inline), takes `-o <path>`,
     and `--max-inline-bytes` has no upper limit; in ephemeral mode it needs `-o` for anything that is not text.
2. **`--json` prints exactly the tool's payload**, so anything documented for a tool holds for the command (for
   `file`: the metadata plus `text` or `saved_to`). A unit test compares the two for every tool, `sync` with an
   explicit `--max-messages 2000`.
3. **The default output is compact text for an agent reading a terminal**: one header line per message with time
   (UTC), author, `id=` and thread facts, then the text; attachments with their `file_id`; and, when there is more
   to read, the exact next command (`older: rc-mcp messages <room id> --before <cursor> …`). Undecryptable
   messages show the reason and hint, never invented text. Hints and notes that name tools are rewritten to name
   commands (`forCli`); a test fails when a new hint names a tool that is not rewritten.
4. **`file` respects the storage rules of `get_file`**: text is printed, other files go to the marked, private
   files directory, nothing is written in ephemeral mode unless the user names a path with `-o`, and every file
   written is 0600.
5. **Staleness is stored in the index.** Each command is a new process, so the in-memory "room list refreshed at"
   and "all rooms synced at" timestamps of the server would reset on every call and every command would spend
   Rocket.Chat's rate limit (10 calls per minute per route by default) on the same refresh. Both live in the
   `meta` table and are shared by CLI commands and a running server. A sync of all rooms counts as a room-list
   refresh, because it starts with one. The syncer caches subscriptions, and with them the room keys, per
   process, and only its own refresh reloads them. So the shared refresh time only lets a new process skip its
   first refresh: once a process has refreshed, its own time decides. Otherwise CLI commands run every minute
   would keep a long-running server on stale keys after a room key change. Timestamps in the future (clock skew)
   are ignored.
6. **Commands are defined in `src/cli/program.ts` with injected dependencies** (app factory, output, exit), so the
   real command definitions are tested offline against the fixture-backed fake Rocket.Chat. `main.ts` only wires
   the real dependencies. The stdout rule still holds: neither module imports `output.ts` statically.

## Consequences

- A new or changed tool must change its command too (CLAUDE.md, "CLI mirrors the tools").
- The CLI pays the startup cost of a process per command: opening the index and unlocking E2EE (one
  `e2e.fetchMyKeys` call and the PBKDF2 derivation). Keys are still never stored, so this cannot be cached.
- In ephemeral mode every command starts with an empty index; the README recommends a persistent data dir for CLI
  use.
- `skills/rocketchat/SKILL.md` documents the commands for Claude Code and ships in the npm package.
