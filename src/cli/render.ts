/**
 * Compact text renderings of the operation results for the CLI. Written for an agent reading a terminal: every
 * message carries its id, times are UTC, and when there is more to read the exact follow-up command is printed.
 * `--json` bypasses all of this and prints the operation result unchanged (the same payload as the MCP tool).
 */
import type { FormattedMessage } from '../mcp/format.ts';
import type { getMessage, getMessages, getThread, getUser, listRooms, search, syncRooms } from '../mcp/operations.ts';

type Rooms = Awaited<ReturnType<typeof listRooms>>;
type Messages = Awaited<ReturnType<typeof getMessages>>;
type Thread = Awaited<ReturnType<typeof getThread>>;
type OneMessage = Awaited<ReturnType<typeof getMessage>>;
type Search = Awaited<ReturnType<typeof search>>;
type Sync = Awaited<ReturnType<typeof syncRooms>>;
type User = Awaited<ReturnType<typeof getUser>>;

/** Rewrites hints and notes that name MCP tools or arguments into the matching CLI commands and options. */
export function forCli(text: string): string {
  return text
    .replace(/Call list_rooms to see room ids and names\./g, 'Run `rc-mcp rooms` to see room ids and names.')
    .replace(/Call list_rooms first\./g, 'Run `rc-mcp rooms` to see room ids and names.')
    .replace(/use get_thread\./g, 'read it with `rc-mcp thread <id>`.')
    .replace(
      /call again with before=older_than_cursor or run sync\./g,
      'page back with --before <cursor> or run `rc-mcp sync <room>`.',
    )
    .replace(/call sync again to continue\./g, 'run `rc-mcp sync` again to continue.')
    .replace(/run sync to extend coverage\./g, 'run `rc-mcp sync` to extend coverage.')
    .replace(/Provide file_id or message_id\./g, 'Provide a file_id or --message <id>.')
    .replace(/thread_id must be a message id or a thread URL\./g, '--thread must be a message id or a thread URL.')
    .replace(
      /message_id must be a message id or a Rocket\.Chat message URL\./g,
      '--message must be a message id or a Rocket.Chat message URL.',
    )
    .replace(
      /Pass the message_id that carries the file, or run sync first\./g,
      'Pass --message <id> or run `rc-mcp sync` first.',
    );
}

/** `2026-03-01T14:05:09.123Z` -> `2026-03-01 14:05`. */
export function shortTime(ts: string | null | undefined): string {
  return ts ? ts.slice(0, 16).replace('T', ' ') : '-';
}

function size(bytes: unknown): string | undefined {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/** Quoting for an argument of a suggested command line: bare when safe, otherwise single-quoted. */
export function shellArg(value: string): string {
  return /^[A-Za-z0-9@%+=:,./_-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function notesLines(notes: readonly string[] | undefined): string[] {
  return (notes ?? []).map((n) => `note: ${forCli(n)}`);
}

function indent(text: string, prefix = '  '): string {
  return text
    .split('\n')
    .map((l) => (l ? prefix + l : prefix.trimEnd()))
    .join('\n');
}

/**
 * One message: a header line (time, author, id, thread facts) followed by its text, attachments and quotes.
 * `withRoom` adds the room name (search results span rooms).
 */
export function renderMessage(
  m: FormattedMessage,
  options: { withRoom?: boolean; withLink?: boolean; inThread?: boolean } = {},
): string {
  const head = [`[${shortTime(m.ts)}]`];
  if (options.withRoom) head.push(m.room ?? m.room_id);
  head.push(m.author, `id=${m.id}`);
  if (m.thread_id && !options.inThread) head.push(`in-thread=${m.thread_id}`);
  if (m.reply_count) head.push(`${m.reply_count} ${m.reply_count === 1 ? 'reply' : 'replies'}`);
  if (m.edited_at) head.push('edited');
  if (m.system_type) head.push(`system=${m.system_type}`);
  const lines = [`${head[0]} ${head.slice(1).join(' · ')}`];
  if (m.undecryptable) {
    lines.push(`  [undecryptable: ${m.undecryptable.reason}] ${m.undecryptable.hint}`);
  } else if (m.text) {
    lines.push(indent(m.text));
  }
  for (const q of m.quotes ?? []) lines.push(`  ↪ quotes id=${q.message_id}`);
  for (const a of m.attachments ?? []) {
    if (a.file_id) {
      const facts = [a.type, size(a.size), a.encrypted ? 'encrypted' : undefined].filter(Boolean).join(', ');
      lines.push(
        `  📎 ${String(a.name ?? 'file')}${facts ? ` (${facts})` : ''} file_id=${String(a.file_id)}${
          a.description ? ` — ${String(a.description)}` : ''
        }`,
      );
    } else if (a.text || a.quoted_author) {
      const who = a.quoted_author ? `${String(a.quoted_author)}: ` : '';
      lines.push(indent(`${who}${String(a.text ?? '')}`, '  > '));
    }
  }
  if (options.withLink) lines.push(`  ${m.permalink}`);
  return lines.join('\n');
}

function roomLabel(room: Record<string, unknown>): string {
  const type = String(room.type ?? '');
  const enc = room.encrypted ? `, encrypted, key ${String(room.key_status)}` : '';
  return `${String(room.name ?? room.id)} (${type}${enc}) id=${String(room.id)}`;
}

export function renderRooms(res: Rooms): string {
  const e2ee = typeof res.e2ee === 'string' ? res.e2ee : `unavailable: ${res.e2ee.reason} — ${res.e2ee.hint}`;
  const lines = [`E2EE: ${e2ee}`, `${res.count} room(s); last activity in UTC`];
  for (const r of res.rooms) {
    const facts = [
      String(r.type),
      r.encrypted ? `encrypted key=${String(r.key_status)}` : undefined,
      r.archived ? 'archived' : undefined,
      `id=${String(r.id)}`,
      `last=${shortTime(r.last_activity as string | null)}`,
      `indexed=${String(r.indexed_messages)}${r.history_complete ? '' : '+'}`,
      r.undecryptable_messages ? `undecryptable=${String(r.undecryptable_messages)}` : undefined,
    ].filter(Boolean);
    const name = r.handle ? `${String(r.name)} (#${String(r.handle)})` : String(r.name);
    lines.push(`${name} · ${facts.join(' · ')}`);
    if (r.topic) lines.push(`  topic: ${String(r.topic).replace(/\s+/g, ' ').slice(0, 160)}`);
    if (r.key_detail) lines.push(`  key: ${String(r.key_detail)}`);
  }
  if (res.rooms.some((r) => !r.history_complete)) {
    lines.push('indexed=N+ means older history is not indexed yet (`rc-mcp sync` fills it in).');
  }
  lines.push(...notesLines(res.notes));
  return lines.join('\n');
}

export function renderMessages(res: Messages, next: { room: string; flags: string[] }): string {
  const lines = [
    `# ${roomLabel(res.room)}`,
    `${res.count} message(s), oldest first, times in UTC`,
    '',
    ...res.messages.flatMap((m) => [renderMessage(m), '']),
  ];
  if (res.has_older && res.older_than_cursor) {
    lines.push(
      `older: rc-mcp messages ${shellArg(next.room)} --before ${res.older_than_cursor}${next.flags.length ? ` ${next.flags.join(' ')}` : ''}`,
    );
  }
  lines.push(...notesLines(res.notes));
  return lines.join('\n').trimEnd();
}

export function renderThread(res: Thread): string {
  const room = 'type' in res.room ? roomLabel(res.room) : `id=${String(res.room.id)}`;
  const lines = [
    `# Thread ${res.root.id} in ${room}`,
    `${res.total_replies} repl${res.total_replies === 1 ? 'y' : 'ies'}${res.truncated ? `, showing the first ${res.returned}` : ''}; times in UTC`,
    '',
    renderMessage(res.root, { withLink: true }),
    '',
    ...res.replies.flatMap((m) => [renderMessage(m, { inThread: true }), '']),
  ];
  if (res.truncated && res.returned < 1000) {
    lines.push(`more: rc-mcp thread ${res.root.id} -n ${Math.min(res.total_replies, 1000)}`);
  }
  if (res.total_replies > 1000) {
    lines.push(
      `note: at most 1000 of the ${res.total_replies} replies can be listed; find the others with \`rc-mcp search <words> -t ${res.root.id}\`.`,
    );
  }
  lines.push(...notesLines(res.notes));
  return lines.join('\n').trimEnd();
}

export function renderOneMessage(res: OneMessage): string {
  const lines = [renderMessage(res.message, { withRoom: true, withLink: true })];
  for (const q of res.quoted_messages ?? []) {
    lines.push('', `quoted message:`);
    lines.push(
      'unavailable' in q
        ? `  id=${q.id} (not available to this account)`
        : indent(renderMessage(q as FormattedMessage, { withRoom: true }), '  '),
    );
  }
  if (res.note) lines.push('', `note: ${forCli(res.note)}`);
  lines.push(...notesLines(res.notes));
  return lines.join('\n');
}

export function renderSearch(res: Search): string {
  const lines: string[] = [];
  for (const r of res.results) {
    const head = [`[${shortTime(r.ts)}]`, r.room ?? r.room_id, r.author, `id=${r.id}`];
    if (r.thread_id) head.push(`in-thread=${r.thread_id}`);
    if (r.reply_count) head.push(`${r.reply_count} ${r.reply_count === 1 ? 'reply' : 'replies'}`);
    if (r.source !== 'index') head.push(`source=${r.source}`);
    lines.push(`${head[0]} ${head.slice(1).join(' · ')}`);
    if (r.undecryptable) lines.push(`  [undecryptable: ${r.undecryptable.reason}] ${r.undecryptable.hint}`);
    else lines.push(`  ${(r.snippet || r.text).replace(/\s*\n\s*/g, ' ').slice(0, 300)}`);
    lines.push(`  ${r.permalink}`);
  }
  lines.push(
    `${res.count} result(s)${res.more_available ? ' (more available: raise -n)' : ''}; index: ${res.index.messages} messages in ${res.index.rooms} rooms; times in UTC`,
  );
  lines.push(...notesLines(res.notes));
  return lines.join('\n');
}

export function renderSync(res: Sync): string {
  const lines = [
    `checked ${res.rooms_checked} rooms: +${res.totals.new} new, ${res.totals.updated} updated, ${res.totals.deleted} deleted, ${res.totals.undecryptable} undecryptable`,
  ];
  for (const r of res.rooms) {
    lines.push(
      `  ${r.room}: +${r.new} ~${r.updated} -${r.deleted}${r.history_complete ? '' : ' (history incomplete)'}${r.error ? ` ERROR ${r.error}` : ''}`,
    );
  }
  if (res.note) lines.push(forCli(res.note));
  return lines.join('\n');
}

export function renderUser(u: User): string {
  const lines = [`@${String(u.username ?? '?')}${u.name ? ` (${u.name})` : ''} id=${u.id}`];
  const add = (label: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== '') lines.push(`  ${label}: ${String(value)}`);
  };
  add('status', u.status);
  add('status text', u.status_text);
  add('bio', u.bio);
  add('roles', u.roles?.join(', '));
  add('utc offset', u.utc_offset);
  add('active', u.active);
  add('type', u.type);
  return lines.join('\n');
}

/** One line describing a downloaded file (CLI `file` command). */
export function renderFileMeta(meta: Record<string, unknown>): string {
  const facts = [
    String(meta.type ?? ''),
    size(meta.size),
    meta.encrypted ? `encrypted, integrity ${String(meta.integrity)}` : 'not encrypted',
    meta.message_id ? `message id=${String(meta.message_id)}` : undefined,
  ].filter(Boolean);
  return `${String(meta.name)} file_id=${String(meta.file_id)} (${facts.join(', ')})`;
}
