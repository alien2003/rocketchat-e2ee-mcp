/**
 * `rc-mcp watch`: prints every new matching message as exactly one stdout line (text, or JSON with --json), so
 * each line is one event for Claude Code's Monitor tool or a shell `while read` loop. Diagnostics and the final
 * cursor go to stderr.
 *
 * Exit status: 0 after --count messages, on a signal, or when --timeout ends after at least one message;
 * 3 when --timeout ends with nothing printed.
 */
import type { App } from '../app.ts';
import type { DeliveredMessage } from '../mcp/watch.ts';
import type { Output } from './program.ts';
import { forCli, shortTime } from './render.ts';

export const EXIT_TIMEOUT = 3;

export interface WatchFlags {
  room?: string[];
  from?: string[];
  thread?: string;
  contains?: string;
  mentionsMe?: boolean;
  includeOwn?: boolean;
  includeSystem?: boolean;
  since?: string;
  cursor?: string;
  count?: number;
  timeout?: number;
  interval?: number;
  json?: boolean;
}

/** Longest message body on one line; the rest is read with `rc-mcp message <id>`. */
const MAX_LINE_BODY = 4000;

/**
 * One line: `[time] room · author · id=… [in-thread=…]: text`. Every kind of line break is shown as ⏎ and other
 * control characters are dropped, so one message is always exactly one line (one Monitor event).
 */
export function renderWatchLine(m: DeliveredMessage): string {
  const head = [`[${shortTime(m.ts)}]`, [m.room ?? m.room_id, m.author, `id=${m.id}`].join(' · ')];
  if (m.thread_id) head.push(`in-thread=${m.thread_id}`);
  if (m.event === 'decrypted') head.push('(decrypted later)');
  if (m.event === 'backlog') head.push('(earlier)');
  let body = m.undecryptable ? `[undecryptable: ${m.undecryptable.reason}]` : m.text;
  for (const a of m.attachments ?? []) {
    if (a.file_id) body += ` [file ${String(a.name ?? 'file')} file_id=${String(a.file_id)}]`;
  }
  body = body
    .replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, ' ⏎ ')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
  if (body.length > MAX_LINE_BODY) {
    body = `${body.slice(0, MAX_LINE_BODY)}… [truncated; rc-mcp message ${m.id}]`;
  }
  return `${head.join(' ')}: ${body}`;
}

export async function runWatch(
  app: App,
  io: Output,
  flags: WatchFlags,
  stderr: (text: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const { MessageWaiter, DEFAULT_POLL_INTERVAL_S } = await import('../mcp/watch.ts');
  const waiter = await MessageWaiter.open(
    app,
    {
      ...(flags.room ? { rooms: flags.room } : {}),
      ...(flags.from ? { from: flags.from } : {}),
      ...(flags.thread ? { thread_id: flags.thread } : {}),
      ...(flags.contains ? { contains: flags.contains } : {}),
      ...(flags.mentionsMe ? { mentions_me: true } : {}),
      ...(flags.includeOwn ? { include_own: true } : {}),
      ...(flags.includeSystem ? { include_system: true } : {}),
      ...(flags.since ? { since: flags.since } : {}),
      ...(flags.cursor ? { cursor: flags.cursor } : {}),
    },
    signal,
  );
  const deadline = flags.timeout ? Date.now() + flags.timeout * 1000 : Number.POSITIVE_INFINITY;
  const reported = new Set<string>();
  const report = () => {
    for (const n of waiter.notes) {
      if (reported.has(n)) continue;
      reported.add(n);
      stderr(`rc-mcp watch: ${forCli(n)}\n`);
    }
  };
  stderr(
    `rc-mcp watch: watching ${waiter.rooms ? `${waiter.rooms.length} room(s)` : 'all rooms'}; cursor ${waiter.cursor}\n`,
  );
  let printed = 0;
  try {
    for (;;) {
      report();
      const left = flags.count ? flags.count - printed : 50;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return printed ? 0 : EXIT_TIMEOUT;
      const res = await waiter.next({
        timeoutMs: Math.min(remaining, 3600_000),
        intervalMs: (flags.interval ?? DEFAULT_POLL_INTERVAL_S) * 1000,
        max: Math.min(left, 50),
        signal,
      });
      // In --json mode each line carries the cursor right after that message: resuming from any line is exact.
      for (const { message, cursor } of res.items) {
        io.out(flags.json ? JSON.stringify({ ...message, cursor }) : renderWatchLine(message));
        printed++;
      }
      if (flags.count && printed >= flags.count) return 0;
      if (res.aborted) return 0;
    }
  } finally {
    report();
    stderr(`rc-mcp watch: ${printed} message(s); resume with --cursor ${waiter.cursor}\n`);
    waiter.close();
  }
}
