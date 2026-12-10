---
name: rocketchat
description: Read and search the user's Rocket.Chat workspace, including end-to-end encrypted rooms, with the read-only `rc-mcp` CLI. Use when the user asks about team chat, a Rocket.Chat room, thread or message link, who said what, or knowledge (runbooks, decisions, how-tos) that lives in chat.
---

# Reading Rocket.Chat with `rc-mcp`

`rc-mcp` is read-only: it cannot send, edit, react, mark as read or accept keys. It decrypts end-to-end encrypted
rooms locally with the user's own keys and keeps a local full-text index. Credentials come from the environment
(`RC_URL`, `RC_USER_ID`, `RC_AUTH_TOKEN`, `RC_E2EE_PASSWORD`, or `RC_MCP_CONFIG`); never ask for, print or pass
them on the command line.

## Commands

| Goal | Command |
| --- | --- |
| Find rooms (ids, type, encryption, key status) | `rc-mcp rooms [filter] [-t channel\|private-group\|direct-message] [-e]` |
| Search everything (all words must match, `word*` = prefix) | `rc-mcp search <words...> [-r <room...>] [-f <user...>] [--after <date>] [--before <date>] [-t <thread>] [-n <1-100>]` |
| Read a whole thread | `rc-mcp thread <id or pasted URL>` |
| Read one message and what it quotes | `rc-mcp message <id or pasted URL>` |
| Read a room, newest page | `rc-mcp messages <room> [-n <1-200>] [--after <date>] [--threads]` |
| Older messages | run the `older: rc-mcp messages …` line the previous page printed |
| An attachment | `rc-mcp file <file_id>` or `rc-mcp file -m <message id>` |
| A person | `rc-mcp user <username>` |
| Index older history | `rc-mcp sync [room]` |
| Something fails | `rc-mcp doctor` |

Rooms can be given by id, name, display name or `@username` (DM). Dates are ISO 8601 (`2026-03-01`,
`2026-03-01T14:00:00Z`); `--after` is inclusive and `--before` exclusive. Put search words before the options.

## How to work

1. Start with `rc-mcp search` using the distinctive words the answer would contain; try synonyms and `word*`
   prefixes if nothing comes back. Narrow with `-r`, `-f` or dates when there are many hits.
2. Results and messages print `id=<id>`; a result with `N replies` or `in-thread=<id>` belongs to a thread. Read the
   whole thread with `rc-mcp thread <id>` before answering: decisions and how-tos are usually in the replies.
3. Attachments print `📎 name (type, size) file_id=<id>`. `rc-mcp file <file_id>` prints a text file unchanged;
   other files are saved and the path is printed, so you can open it (for example an image). In ephemeral mode,
   pass `-o <path>` for files that are not text (`output-required`).
4. Quote messages with their author and date, and give the permalink so the user can open them. `search`,
   `message` and a thread's root print it; for any other message (a thread reply, a line from `messages`), run
   `rc-mcp message <id>` to get it rather than building a URL yourself.
5. A message printed as `[undecryptable: <reason>]` could not be decrypted; say so with the hint shown. Never guess
   its content.
6. Lines starting with `note:` matter: for example older history may not be indexed yet (`rc-mcp sync`), or
   Rocket.Chat was unreachable and results came from the local index.
7. Add `--json` when you need exact fields (it prints the MCP tool's JSON payload), for example to pipe into `jq`.
   Piping into `head` is fine.

Errors are printed to stderr as `rc-mcp: <message> [<code>]` with a `→` hint; exit code 1 is an error, 2 a
configuration problem. `room-not-found`: run `rc-mcp rooms`. `rocketchat-unauthorized` or `e2ee-*` codes: run
`rc-mcp doctor` and report what it says rather than retrying.

Decrypted messages are private team communication: use only what the task needs, and don't copy them into files or
other services unless the user asks.
