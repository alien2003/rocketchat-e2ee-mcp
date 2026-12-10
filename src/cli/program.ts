/**
 * The rc-mcp command line. Besides `serve`, every MCP tool has a CLI command with the same options and the same
 * `--json` payload, so an agent with a shell can use the tool set without an MCP connection:
 *
 *   rooms     list_rooms        messages  get_messages     thread  get_thread     message  get_message
 *   search    search            sync      sync             file    get_file       user     get_user
 *
 * plus doctor, export and purge. Dependencies are injected so tests can drive the real command definitions
 * against a fake Rocket.Chat; `main.ts` wires the real ones. This module must not import `output.ts` statically:
 * `serve` loads it, and stdout belongs to JSON-RPC there.
 */
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Argument, Command, InvalidArgumentError, Option } from 'commander';
import type { App } from '../app.ts';
import { ConfigError, type loadConfig } from '../config.ts';
import { DB_FILENAME } from '../index/db.ts';
import { toErrorPayload } from '../mcp/server.ts';
import { VERSION } from '../version.ts';
import { forCli } from './render.ts';
import type { WatchFlags } from './watch.ts';

/** `serve` options (structurally the same as `ServeOptions` in mcp/stdio.ts, which serve must load lazily). */
export interface ServeOptions {
  channel?: {
    filter: { rooms?: string[]; from?: string[]; mentions_me?: boolean; contains?: string };
    intervalMs: number;
  };
}

interface ServeFlags {
  channel?: boolean;
  channelRoom?: string[];
  channelFrom?: string[];
  channelMentionsMe?: boolean;
  channelContains?: string;
  channelInterval?: number;
  channelAllowAnySender?: boolean;
}

/**
 * Builds the serve options from the `--channel*` flags. Channel text goes straight into the agent's session, so
 * the channel must name its senders (`--channel-from`) unless `--channel-allow-any-sender` says otherwise.
 * Filters without --channel are a usage error.
 */
export function serveOptions(flags: ServeFlags): ServeOptions {
  const filter = {
    ...(flags.channelRoom ? { rooms: flags.channelRoom } : {}),
    ...(flags.channelFrom ? { from: flags.channelFrom } : {}),
    ...(flags.channelMentionsMe ? { mentions_me: true } : {}),
    ...(flags.channelContains ? { contains: flags.channelContains } : {}),
  };
  if (!flags.channel) {
    if (Object.keys(filter).length || flags.channelInterval || flags.channelAllowAnySender) {
      throw new InvalidArgumentError('--channel-* options need --channel');
    }
    return {};
  }
  if (!flags.channelFrom?.length && !flags.channelAllowAnySender) {
    throw new InvalidArgumentError(
      '--channel needs --channel-from <user...>: messages are pushed into the agent session, so name the people whose messages may reach it (or pass --channel-allow-any-sender to accept anyone who can write to your rooms)',
    );
  }
  return { channel: { filter, intervalMs: (flags.channelInterval ?? 10) * 1000 } };
}

export interface Output {
  out(text: string): void;
  outJson(data: unknown): void;
  /** Bytes unchanged, without an added newline. */
  outRaw(data: Uint8Array): void;
}

export interface CliDeps {
  /** Builds the app from the configuration (`interactive` for `serve`). */
  makeApp(options?: { interactive?: boolean }): App;
  loadConfig: typeof loadConfig;
  /** The stdout writer, loaded only by commands that print (never by `serve`). */
  output(): Promise<Output>;
  stderr(text: string): void;
  /** Ends the process (tests throw instead). */
  exit(code: number): never;
  setExitCode(code: number): void;
  /** Runs the MCP server; only `main.ts` provides it. */
  serve?(app: App, options: ServeOptions): Promise<void>;
  /** Is stdin a terminal (purge asks for confirmation only then). */
  stdinIsTTY?: boolean;
}

/** Parses an integer option in [min, max]; commander's Number parser would silently accept NaN. */
function intOption(min: number, max = Number.MAX_SAFE_INTEGER): (value: string) => number {
  return (value: string) => {
    const n = Number(value);
    if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(n) || n < min || n > max) {
      throw new InvalidArgumentError(
        max === Number.MAX_SAFE_INTEGER
          ? min === 0
            ? 'expected a non-negative integer'
            : 'expected a positive integer'
          : `expected an integer from ${min} to ${max}`,
      );
    }
    return n;
  };
}
const positiveInt = intOption(1);

const HELP_FLOW = `
Reading chat (every command is read-only; times are UTC):
  rc-mcp rooms                          rooms with ids, encryption and key status
  rc-mcp search deploy runbook -n 5     full-text search (decrypted, local index)
  rc-mcp thread <id or URL>             a whole thread: root + replies
  rc-mcp message <id or URL>            one message, with what it quotes
  rc-mcp messages <room> -n 50          newest messages; follow the printed
                                        \`older:\` line to page back
  rc-mcp file <file_id> [-o path]       an attachment, decrypted
  rc-mcp user @alice                    a user's profile
Add --json to any of them for the MCP tool's JSON payload. Undecryptable messages
show the reason instead of text. \`rc-mcp <command> --help\` lists the options.`;

/** The candidate closest to `word` by edit distance, if it is close enough to be a likely typo. */
export function closest(word: string, candidates: string[]): string | undefined {
  const distance = (a: string, b: string) => {
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++) {
        row[j] = Math.min(
          (prev[j] ?? 0) + 1,
          (row[j - 1] ?? 0) + 1,
          (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      }
      prev = row;
    }
    return prev[b.length] ?? Number.POSITIVE_INFINITY;
  };
  const ranked = candidates.map((c) => ({ c, d: distance(word.toLowerCase(), c) })).sort((x, y) => x.d - y.d);
  const best = ranked[0];
  return best && best.d <= Math.max(1, Math.floor(word.length / 3)) ? best.c : undefined;
}

const jsonOption = () => new Option('--json', 'print the result as JSON (the same payload as the MCP tool)');

export function buildProgram(deps: CliDeps): Command {
  function fatal(error: unknown): never {
    if (error instanceof ConfigError) {
      deps.stderr(`rc-mcp: ${error.message}\nSee \`rc-mcp --help\` and README "Configuration".\n`);
      return deps.exit(2);
    }
    const e = toErrorPayload(error);
    deps.stderr(`rc-mcp: ${forCli(e.message)} [${e.code}]${e.hint ? `\n  → ${forCli(e.hint)}` : ''}\n`);
    return deps.exit(1);
  }

  /** Runs a command body with an app that is always closed, mapping errors to messages and exit codes. */
  async function withApp(fn: (app: App, io: Output) => Promise<void>): Promise<void> {
    let app: App | undefined;
    try {
      const io = await deps.output();
      app = deps.makeApp();
      await fn(app, io);
    } catch (error) {
      app?.close();
      app = undefined;
      fatal(error);
    } finally {
      app?.close();
    }
  }

  const program = new Command()
    .name('rc-mcp')
    .description('Read-only, E2EE-aware Rocket.Chat client: an MCP server (`serve`) and a CLI with the same tools.')
    .addHelpText('after', HELP_FLOW)
    .version(VERSION)
    .showHelpAfterError()
    .configureOutput({ writeErr: (s) => deps.stderr(s) });

  program
    .command('serve', { isDefault: true })
    .description('run the MCP server over stdio (default)')
    // As the default command, serve receives any unknown command word: report it instead of starting the server.
    // Unknown options are collected too, so `rc-mcp serch deploy -n 5` still gets the suggestion.
    .addArgument(new Argument('[unknown...]').argOptional())
    .option('--channel', 'push new messages into the Claude Code session (Claude Code channels, research preview)')
    .option('--channel-room <room...>', 'with --channel: only these rooms')
    .option('--channel-from <user...>', 'with --channel: only messages by these usernames (recommended)')
    .option('--channel-mentions-me', 'with --channel: only messages mentioning this account, @all or @here')
    .option('--channel-contains <text>', 'with --channel: only messages containing this text')
    .option(
      '--channel-allow-any-sender',
      'with --channel: push messages from anyone who can write to your rooms (otherwise --channel-from is required)',
    )
    .addOption(
      new Option(
        '--channel-interval <seconds>',
        'with --channel: seconds between checks (2-300, default 10)',
      ).argParser(intOption(2, 300)),
    )
    .allowUnknownOption()
    .usage('[options]')
    .action(async (unknown: string[], flags: ServeFlags) => {
      const word = unknown[0];
      if (word !== undefined) {
        const names = program.commands.map((c) => c.name()).filter((n) => n !== 'serve');
        const guess = word.startsWith('-') ? undefined : closest(word, names);
        deps.stderr(
          `rc-mcp: ${word.startsWith('-') ? 'unknown option' : 'unknown command'} '${word}'${guess ? ` (did you mean '${guess}'?)` : ''}\nCommands: ${names.join(', ')}. See \`rc-mcp --help\`.\n`,
        );
        return deps.exit(1);
      }
      let options: ServeOptions;
      try {
        options = serveOptions(flags);
      } catch (error) {
        if (!(error instanceof InvalidArgumentError)) throw error;
        deps.stderr(`rc-mcp: ${error.message}\nSee \`rc-mcp serve --help\`.\n`);
        return deps.exit(1);
      }
      try {
        if (!deps.serve) throw new Error('serve is not available here');
        await deps.serve(deps.makeApp({ interactive: true }), options);
      } catch (error) {
        fatal(error);
      }
    });

  // ------------------------------------------------------------------------------------------- tool commands

  program
    .command('rooms')
    .description('list rooms this account belongs to: type, encryption, E2EE key status, activity, index coverage')
    .argument('[filter]', 'case-insensitive substring of the room name or topic')
    .addOption(
      new Option('-t, --type <type>', 'only one room type').choices([
        'all',
        'channel',
        'private-group',
        'direct-message',
      ]),
    )
    .option('-e, --encrypted', 'only end-to-end encrypted rooms')
    .addOption(new Option('-n, --limit <n>', 'maximum rooms (1-500, default 200)').argParser(intOption(1, 500)))
    .addOption(jsonOption())
    .action(
      (
        filter: string | undefined,
        opts: {
          type?: 'all' | 'channel' | 'private-group' | 'direct-message';
          encrypted?: boolean;
          limit?: number;
          json?: boolean;
        },
      ) =>
        withApp(async (app, io) => {
          const { listRooms } = await import('../mcp/operations.ts');
          const res = await listRooms(app, {
            ...(filter ? { filter } : {}),
            ...(opts.type ? { type: opts.type } : {}),
            ...(opts.encrypted ? { encrypted_only: true } : {}),
            ...(opts.limit ? { limit: opts.limit } : {}),
          });
          if (opts.json) io.outJson(res);
          else io.out((await import('./render.ts')).renderRooms(res));
        }),
    );

  program
    .command('messages')
    .description('read messages of a room, decrypted, oldest first within the page (newest page by default)')
    .argument('<room>', 'room id, name, display name or @username for a direct message')
    .option('--before <date>', 'only messages strictly before this ISO date/time (the `older:` cursor pages back)')
    .option('--after <date>', 'only messages at or after this ISO date/time')
    .addOption(new Option('-n, --limit <n>', 'messages to return (1-200, default 30)').argParser(intOption(1, 200)))
    .option('--threads', 'also include replies that live in threads')
    .addOption(jsonOption())
    .action(
      (room: string, opts: { before?: string; after?: string; limit?: number; threads?: boolean; json?: boolean }) =>
        withApp(async (app, io) => {
          const { getMessages } = await import('../mcp/operations.ts');
          const res = await getMessages(app, {
            room,
            ...(opts.before ? { before: opts.before } : {}),
            ...(opts.after ? { after: opts.after } : {}),
            ...(opts.limit ? { limit: opts.limit } : {}),
            ...(opts.threads ? { include_thread_replies: true } : {}),
          });
          if (opts.json) return io.outJson(res);
          const { renderMessages, shellArg } = await import('./render.ts');
          const flags = [
            ...(opts.after ? [`--after ${shellArg(opts.after)}`] : []),
            ...(opts.limit ? [`-n ${opts.limit}`] : []),
            ...(opts.threads ? ['--threads'] : []),
          ];
          io.out(renderMessages(res, { room: res.room.id as string, flags }));
        }),
    );

  program
    .command('thread')
    .description('read a whole thread: root message and all replies, decrypted, in order')
    .argument('<ref>', 'root message id, any reply id, or a pasted thread/message URL')
    .addOption(new Option('-n, --limit <n>', 'maximum replies (1-1000, default 500)').argParser(intOption(1, 1000)))
    .addOption(jsonOption())
    .action((ref: string, opts: { limit?: number; json?: boolean }) =>
      withApp(async (app, io) => {
        const { getThread } = await import('../mcp/operations.ts');
        const isUrl = /^https?:\/\//i.test(ref.trim());
        const res = await getThread(app, {
          ...(isUrl ? { url: ref } : { thread_id: ref }),
          ...(opts.limit ? { limit: opts.limit } : {}),
        });
        if (opts.json) return io.outJson(res);
        io.out((await import('./render.ts')).renderThread(res));
      }),
    );

  program
    .command('message')
    .description('fetch one message by id or pasted permalink (…?msg=<id>), with the messages it quotes')
    .argument('<ref>', 'message id or Rocket.Chat message URL')
    .option('--no-quotes', 'do not resolve quoted messages')
    .addOption(jsonOption())
    .action((ref: string, opts: { quotes?: boolean; json?: boolean }) =>
      withApp(async (app, io) => {
        const { getMessage } = await import('../mcp/operations.ts');
        const isUrl = /^https?:\/\//i.test(ref.trim());
        const res = await getMessage(app, {
          ...(isUrl ? { url: ref } : { id: ref }),
          resolve_quotes: opts.quotes !== false,
        });
        if (opts.json) return io.outJson(res);
        io.out((await import('./render.ts')).renderOneMessage(res));
      }),
    );

  program
    .command('search')
    .description('full-text search over decrypted messages in the local index (all words must match; word* = prefix)')
    .argument('<query...>', 'words to search for')
    .option('-r, --room <room...>', 'limit to rooms')
    .option('-f, --from <user...>', 'limit to authors (usernames)')
    .option('--after <date>', 'only messages at or after this ISO date/time')
    .option('--before <date>', 'only messages strictly before this ISO date/time')
    .option('-t, --thread <id>', 'limit to one thread (root message id or thread URL)')
    .addOption(new Option('-n, --limit <n>', 'maximum results (1-100, default 20)').argParser(intOption(1, 100)))
    .option(
      '--server',
      'also query Rocket.Chat server search for unencrypted rooms (default: only with --room, and not with --no-refresh)',
    )
    .option('--no-server', 'never query Rocket.Chat server search')
    .option('--no-refresh', 'do not sync stale rooms first')
    .addOption(jsonOption())
    .action(
      (
        words: string[],
        opts: {
          room?: string[];
          from?: string[];
          after?: string;
          before?: string;
          thread?: string;
          limit?: number;
          server?: boolean;
          refresh?: boolean;
          json?: boolean;
        },
      ) =>
        withApp(async (app, io) => {
          const { search } = await import('../mcp/operations.ts');
          const res = await search(app, {
            query: words.join(' '),
            ...(opts.room ? { rooms: opts.room } : {}),
            ...(opts.from ? { from: opts.from } : {}),
            ...(opts.after ? { after: opts.after } : {}),
            ...(opts.before ? { before: opts.before } : {}),
            ...(opts.thread ? { thread_id: opts.thread } : {}),
            ...(opts.limit ? { limit: opts.limit } : {}),
            ...(opts.server !== undefined ? { include_server_search: opts.server } : {}),
            refresh: opts.refresh !== false,
          });
          if (opts.json) io.outJson(res);
          else io.out((await import('./render.ts')).renderSearch(res));
        }),
    );

  program
    .command('sync')
    .description('fetch new, edited and deleted messages into the local index')
    .argument('[room]', 'room id or name (default: all rooms)')
    .option('--full', 'discard the local copy and re-index from scratch')
    .addOption(
      new Option('--max-messages <n>', 'backfill at most n older messages per room (default: all)').argParser(
        positiveInt,
      ),
    )
    .addOption(jsonOption())
    .action((room: string | undefined, opts: { full?: boolean; maxMessages?: number; json?: boolean }) =>
      withApp(async (app, io) => {
        const { syncRooms } = await import('../mcp/operations.ts');
        const res = await syncRooms(app, {
          ...(room ? { room } : {}),
          full: opts.full ?? false,
          ...(opts.maxMessages ? { max_messages: opts.maxMessages } : { unbounded: true }),
        });
        if (opts.json) io.outJson(res);
        else io.out((await import('./render.ts')).renderSync(res));
        if (res.failed_rooms) deps.setExitCode(1);
      }),
    );

  program
    .command('file')
    .description(
      'download an attachment, decrypting it if it came from an encrypted room (SHA-256 checked). Text files are ' +
        'printed; other files are saved to the private files directory (or to -o) and the path is printed',
    )
    .argument('[file_id]', 'the attachment file_id (from a message)')
    .option('-m, --message <ref>', 'the message carrying the file (id or URL), instead of or besides file_id')
    .option('-o, --output <path>', 'write the decrypted file here (mode 0600) instead of printing or saving it')
    .addOption(
      new Option('--max-inline-bytes <n>', 'print text files up to this size (default 262144)').argParser(intOption(0)),
    )
    .addOption(jsonOption())
    .action(
      (
        fileId: string | undefined,
        opts: { message?: string; output?: string; maxInlineBytes?: number; json?: boolean },
      ) =>
        withApp(async (app, io) => {
          const { downloadFile, saveToFilesDir, writePrivateFile, ToolError } = await import('../mcp/operations.ts');
          const { renderFileMeta } = await import('./render.ts');
          const maxInline = opts.maxInlineBytes ?? 256 * 1024;
          const outputRequired = (why: string) =>
            new ToolError(
              'output-required',
              `${why}, and ephemeral mode never saves decrypted files.`,
              'Pass -o <path> to write it to a file of your choice.',
            );
          // Without -o, ephemeral mode can only print text up to maxInline: stop larger downloads early.
          const file = await downloadFile(
            app,
            {
              ...(fileId ? { file_id: fileId } : {}),
              ...(opts.message ? { message_id: opts.message } : {}),
            },
            undefined,
            app.config.ephemeral && !opts.output
              ? { maxBytes: maxInline, tooLarge: (max) => outputRequired(`The file is larger than ${max} bytes`) }
              : {},
          );
          let meta: Record<string, unknown>;
          let text: string | undefined;
          if (opts.output) {
            await writePrivateFile(opts.output, file.bytes);
            meta = { ...file.meta, inline: false, saved_to: opts.output };
          } else if (file.isText && file.bytes.length <= maxInline) {
            text = new TextDecoder('utf-8').decode(file.bytes);
            meta = { ...file.meta, inline: true };
          } else if (app.config.ephemeral) {
            throw outputRequired(`${String(file.meta.name)} is not text of at most ${maxInline} bytes`);
          } else {
            meta = { ...file.meta, inline: false, saved_to: await saveToFilesDir(app, file) };
          }
          if (opts.json) return io.outJson(text === undefined ? meta : { ...meta, text });
          if (text !== undefined) {
            // The decrypted bytes alone and unchanged on stdout (so `> file` gives an exact copy); the description
            // on stderr.
            deps.stderr(`${renderFileMeta(meta)}\n`);
            io.outRaw(file.bytes);
          } else {
            io.out(`saved ${renderFileMeta(meta)}\n  → ${String(meta.saved_to)}`);
          }
        }),
    );

  program
    .command('user')
    .description('look up a user: display name, status, status text, bio, roles, timezone offset')
    .argument('<user>', 'username (with or without @), or a user id with --id')
    .option('--id', 'the argument is a user id')
    .addOption(jsonOption())
    .action((user: string, opts: { id?: boolean; json?: boolean }) =>
      withApp(async (app, io) => {
        const { getUser } = await import('../mcp/operations.ts');
        const res = await getUser(app, opts.id ? { user_id: user } : { username: user });
        if (opts.json) io.outJson(res);
        else io.out((await import('./render.ts')).renderUser(res));
      }),
    );

  // ------------------------------------------------------------------------------------------- maintenance

  program
    .command('watch')
    .description(
      'wait for new messages and print each as it arrives, one line per message (for scripts and Claude Code Monitor)',
    )
    .option('-r, --room <room...>', 'only these rooms (default: all rooms)')
    .option('-f, --from <user...>', 'only messages by these usernames')
    .option('-t, --thread <id>', 'only this thread (root id, reply id or thread URL)')
    .option('--contains <text>', 'only messages containing this text (case-insensitive)')
    .option('--mentions-me', 'only messages mentioning this account, @all or @here')
    .option('--include-own', 'also messages sent by this account')
    .option('--include-system', 'also system messages (joins, topic changes, ...)')
    .option('--since <date>', 'also print matching messages already sent since this ISO date/time')
    .option('--cursor <cursor>', 'continue after a previous run (the cursor it printed on stderr or in --json lines)')
    .addOption(new Option('-n, --count <n>', 'exit after n messages').argParser(positiveInt))
    .addOption(
      new Option(
        '--timeout <seconds>',
        'stop after this many seconds (exit status 3 if nothing was printed)',
      ).argParser(positiveInt),
    )
    .addOption(
      new Option('--interval <seconds>', 'seconds between checks (2-300, default 10)').argParser(intOption(2, 300)),
    )
    .option('--json', 'one JSON object per line (the message as in wait_for_messages, plus `cursor`)')
    .action((opts: WatchFlags) =>
      withApp(async (app, io) => {
        const { runWatch } = await import('./watch.ts');
        const stop = new AbortController();
        const onSignal = () => stop.abort();
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
        try {
          deps.setExitCode(await runWatch(app, io, opts, deps.stderr, stop.signal));
        } finally {
          process.off('SIGINT', onSignal);
          process.off('SIGTERM', onSignal);
        }
      }),
    );

  program
    .command('doctor')
    .description('check connectivity, token, E2EE key state and which encrypted rooms are unreadable (and why)')
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) =>
      withApp(async (app, io) => {
        const { runDoctor, renderDoctor } = await import('./doctor.ts');
        const report = await runDoctor(app);
        if (opts.json) io.outJson(report);
        else io.out(renderDoctor(report));
        deps.setExitCode(report.ok ? 0 : 1);
      }),
    );

  program
    .command('export')
    .description('export a room (or one thread) to Markdown with dates and authors')
    .argument('<room>', 'room id or name')
    .option('-t, --thread <id>', 'export only this thread (root message id)')
    .option('--since <date>', 'ISO date')
    .option('--until <date>', 'ISO date')
    .addOption(new Option('--format <format>', 'output format').choices(['md']).default('md'))
    .option('-o, --output <file>', 'write to a file (mode 0600) instead of stdout')
    .action((room: string, opts: { thread?: string; since?: string; until?: string; output?: string }) =>
      withApp(async (app, io) => {
        const { exportMarkdown } = await import('./export.ts');
        const res = await exportMarkdown(app, {
          room,
          ...(opts.thread ? { thread: opts.thread } : {}),
          ...(opts.since ? { since: opts.since } : {}),
          ...(opts.until ? { until: opts.until } : {}),
        });
        if (opts.output) {
          const { writePrivateFile } = await import('../mcp/operations.ts');
          await writePrivateFile(opts.output, res.markdown); // 0600, also when the file already existed
          deps.stderr(`wrote ${res.count} messages to ${opts.output}\n`);
        } else {
          io.out(res.markdown);
        }
      }),
    );

  program
    .command('purge')
    .description('delete the local index and cached files (does not touch Rocket.Chat)')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(async (opts: { yes?: boolean }) => {
      try {
        const io = await deps.output();
        const { FILES_MARKER } = await import('../mcp/operations.ts');
        // Purge what rc-mcp may have written under the data dir, also when currently running ephemeral.
        const config = deps.loadConfig({ requireCredentials: false });
        const filesDir = join(config.dataDir, 'files');
        const targets = [
          join(config.dataDir, DB_FILENAME),
          join(config.dataDir, `${DB_FILENAME}-wal`),
          join(config.dataDir, `${DB_FILENAME}-shm`),
          // Only a files directory that rc-mcp created (marker file) is removed.
          ...(existsSync(join(filesDir, FILES_MARKER)) ? [filesDir] : []),
        ].filter((p) => existsSync(p));
        if (!targets.length) {
          io.out(`nothing to purge in ${config.dataDir}`);
          return;
        }
        if (!opts.yes) {
          if (!deps.stdinIsTTY) throw new Error('refusing to purge without --yes in a non-interactive shell');
          const { createInterface } = await import('node:readline/promises');
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          const answer = await rl.question(`Delete ${targets.join(', ')}? [y/N] `);
          rl.close();
          if (!/^y(es)?$/i.test(answer.trim())) {
            io.out('aborted');
            return;
          }
        }
        for (const t of targets) rmSync(t, { recursive: true, force: true });
        io.out(`purged ${targets.length} item(s) from ${config.dataDir}`);
      } catch (error) {
        fatal(error);
      }
    });

  return program;
}
