/**
 * Waiting for new messages: shared by the `wait_for_messages` MCP tool, `rc-mcp watch` and the Claude Code
 * channel (`rc-mcp serve --channel`). See ADR 0005.
 */
import { randomUUID } from 'node:crypto';
import type { App } from '../app.ts';
import type { MessageRecord } from '../index/store.ts';
import {
  collectEvents,
  decodeCursor,
  encodeCursor,
  MAX_LOOKBACK_MS,
  MIN_POLL_INTERVAL_MS,
  matchesFilter,
  type PollResult,
  type WatchCursor,
  type WatchFilter,
} from '../index/watch.ts';
import { createLogger } from '../logger.ts';
import { RcApiError } from '../rc-api/errors.ts';
import { type FormattedMessage, formatMessage, parseMessageRef } from './format.ts';
import { fetchMessage, normalizeDate, resolveRoom, ToolError } from './operations.ts';

const log = createLogger({ name: 'wait' });

export const DEFAULT_POLL_INTERVAL_S = 10;
/** Most `since` backlog messages one waiter takes (a note says when there were more). */
const MAX_BACKLOG = 2000;

export interface WaitArgs {
  rooms?: string[];
  from?: string[];
  thread_id?: string;
  contains?: string;
  mentions_me?: boolean;
  include_own?: boolean;
  include_system?: boolean;
  since?: string;
  cursor?: string;
}

export type DeliveredMessage = FormattedMessage & { event: 'new' | 'decrypted' | 'backlog' };

export interface DeliveredItem {
  message: DeliveredMessage;
  /** Cursor right after this message: resuming from it continues with the next one. */
  cursor: string;
}

export interface NextOptions {
  /** Give up after this long without a match (0 = check once). */
  timeoutMs: number;
  intervalMs?: number;
  max?: number;
  signal?: AbortSignal | undefined;
  /** Called after every poll (MCP progress notifications keep the call alive). */
  onPoll?: (elapsedMs: number) => void | Promise<void>;
}

export interface NextResult {
  items: DeliveredItem[];
  timedOut: boolean;
  aborted: boolean;
}

/** Resolves after `ms`, or as soon as `signal` aborts. Leaves no listener or timer behind. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** `task`, or undefined when `signal` aborts or `deadline` (epoch ms) passes first. `task` must not reject. */
async function raceStop<T>(task: Promise<T>, signal?: AbortSignal, deadline?: number): Promise<T | undefined> {
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) stop.abort();
  const stopped = sleep(deadline === undefined ? 2 ** 31 - 1 : Math.max(0, deadline - Date.now()), stop.signal);
  try {
    return await Promise.race([task, stopped.then(() => undefined)]);
  } finally {
    stop.abort();
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Errors a waiter rides out (the index keeps the cursor; the next poll catches up). */
export function isTransient(error: unknown): error is RcApiError {
  return error instanceof RcApiError && ['network', 'timeout', 'server-error', 'rate-limited'].includes(error.code);
}

function newScope(): string {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}

/** Resolves a thread reference (root id, reply id, permalink or thread URL) to the thread's root id. */
async function resolveThread(app: App, ref: string): Promise<string> {
  const parsed = parseMessageRef(ref);
  const id = parsed.threadId ?? parsed.messageId;
  if (!id) throw new ToolError('invalid-argument', 'thread_id must be a message id or a thread URL.');
  try {
    const m = await fetchMessage(app, id);
    return m.tmid ?? m.id;
  } catch (error) {
    if (error instanceof RcApiError && (error.code === 'bad-request' || error.code === 'not-found')) {
      throw new ToolError('message-not-found', `No message ${id} visible to this account.`, 'Check the thread id.');
    }
    throw error;
  }
}

/** One logical subscription to new messages, with its own filter and cursor. */
export class MessageWaiter {
  private readonly app: App;
  private readonly filter: WatchFilter;
  private cursorState: WatchCursor;
  private readonly release: () => void;
  private pollMaxAgeMs = 0;
  readonly notes: string[];
  readonly rooms: string[] | undefined;

  private constructor(init: {
    app: App;
    filter: WatchFilter;
    cursor: WatchCursor;
    release: () => void;
    notes: string[];
    rooms: string[] | undefined;
  }) {
    this.app = init.app;
    this.filter = init.filter;
    this.cursorState = init.cursor;
    this.release = init.release;
    this.notes = init.notes;
    this.rooms = init.rooms;
  }

  /** Opaque resume point: pass it back (`cursor`) to continue exactly where this waiter stopped. */
  get cursor(): string {
    return encodeCursor(this.cursorState);
  }

  static async open(app: App, args: WaitArgs, signal?: AbortSignal): Promise<MessageWaiter> {
    const notes: string[] = [];
    let resumed: WatchCursor | undefined;
    if (args.cursor) {
      resumed = decodeCursor(args.cursor);
      if (!resumed) {
        throw new ToolError(
          'invalid-argument',
          'cursor is not a cursor returned by wait_for_messages / rc-mcp watch.',
          'Omit it to start from now.',
        );
      }
    }
    const since = normalizeDate(args.since, 'since');

    // Resolve rooms (also loads the room list).
    const rooms: string[] | undefined = args.rooms?.length ? [] : undefined;
    for (const ref of args.rooms ?? []) rooms?.push((await resolveRoom(app, ref, notes)).rid);
    if (!rooms) {
      if (!app.hasLocalData) await app.refreshRooms(0);
      else {
        const r = await app.soft('refresh the room list', () => app.refreshRooms());
        if (!r.ok) notes.push(r.note);
      }
    }
    const threadId = args.thread_id ? await resolveThread(app, args.thread_id) : undefined;
    let mentions: string[] | undefined;
    if (args.mentions_me || app.client.serverNow === undefined) {
      // Also the cheapest way to learn the server clock: "now" must come from the server, not the local clock.
      const me = await app.me();
      if (args.mentions_me) {
        mentions = [me.username?.toLowerCase(), 'all', 'here'].filter((x): x is string => Boolean(x));
      }
    }

    const store = app.store;
    // Before anything is fetched: every event recorded from here on is a candidate.
    const logId = store.eventLogId();
    const startSeq = store.maxEventSeq();
    // A message created after this point has ts >= the last Date header plus the time elapsed since.
    const now = app.serverTime();
    let floorMs = resumed?.floor ?? (since ? Date.parse(since) : now);
    if (floorMs < now - MAX_LOOKBACK_MS) {
      floorMs = now - MAX_LOOKBACK_MS;
      notes.push('Watching starts at most 28 days back; older messages are not returned (use search for them).');
    }
    let seq = startSeq;
    let backlogFrom: number | undefined = since && !resumed ? floorMs : undefined;
    if (resumed && resumed.log === logId) {
      seq = resumed.seq;
      const min = store.minEventSeq();
      if (min > 0 && resumed.seq < min - 1) {
        notes.push('Events after this cursor were pruned from the index; some messages may have been missed.');
      }
    } else if (resumed) {
      backlogFrom = floorMs;
      notes.push(
        'The cursor belongs to another index (purged, in-memory or another data directory): matching messages since it was created are returned again where they are indexed.',
      );
    }

    const usernames = args.from?.map((u) => u.trim().replace(/^@/, '').trim().toLowerCase()).filter(Boolean);
    const filter: WatchFilter = {
      ...(rooms ? { rids: new Set(rooms) } : {}),
      ...(usernames?.length ? { usernames: new Set(usernames) } : {}),
      ...(threadId ? { threadId } : {}),
      ...(args.contains?.trim() ? { contains: args.contains.trim().toLowerCase() } : {}),
      ...(mentions ? { mentions } : {}),
      ownUserId: app.config.userId,
      includeOwn: args.include_own ?? false,
      includeSystem: args.include_system ?? false,
      floor: new Date(floorMs).toISOString(),
    };

    const release = app.watcher().addScope(rooms, floorMs);
    try {
      const waiter = new MessageWaiter({
        app,
        filter,
        cursor: { log: logId, seq, floor: floorMs, scope: resumed?.scope ?? newScope() },
        release,
        notes,
        rooms,
      });
      await waiter.pollOnce(signal);
      if (backlogFrom !== undefined) await waiter.loadBacklog(backlogFrom, startSeq);
      return waiter;
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Messages from `fromMs` on that were already indexed when the waiter started become `backlog` events of this
   * waiter (so limits, resuming and per-message cursors work as for new messages). For named rooms, recent
   * history is loaded first: a room followed only from a later point would have a gap.
   */
  private async loadBacklog(fromMs: number, afterSeq: number): Promise<void> {
    const app = this.app;
    for (const rid of this.rooms ?? []) {
      if (app.store.getSyncState(rid)?.backfillDone) continue;
      const r = await app.soft('load recent history', async () =>
        (await app.syncer()).syncRoom(rid, { skipIncremental: true, maxMessages: 200 }),
      );
      if (!r.ok) this.note(r.note);
    }
    const from = new Date(fromMs).toISOString();
    const matches: MessageRecord[] = [];
    let after: { ts: string; id: string } | undefined;
    for (;;) {
      const page = app.store.messagesSince(from, this.rooms, after, 500);
      for (const m of page) if (matchesFilter(m, this.filter)) matches.push(m);
      const last = page.at(-1);
      if (page.length < 500 || !last || matches.length > MAX_BACKLOG) break;
      after = { ts: last.ts, id: last.id };
    }
    if (matches.length > MAX_BACKLOG) {
      this.note(`More than ${MAX_BACKLOG} earlier messages match; only the oldest ${MAX_BACKLOG} are returned.`);
    }
    app.store.appendBacklog(this.cursorState.scope, matches.slice(0, MAX_BACKLOG), afterSeq);
  }

  private async pollOnce(signal?: AbortSignal, deadline?: number): Promise<void> {
    // The shared poll keeps running if this waiter stops waiting; its outcome is then simply not used.
    const task = this.app
      .watcher()
      .poll({ maxAgeMs: this.pollMaxAgeMs })
      .then(
        (result: PollResult) => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    const res = await raceStop(task, signal, deadline);
    if (!res) return;
    if (res.ok) {
      for (const e of res.result.errors) this.note(`sync problem (will retry): ${e}`);
      return;
    }
    if (!isTransient(res.error)) throw res.error;
    this.note(`could not check Rocket.Chat (${res.error.code}: ${res.error.message}); will retry`);
    log.warn('poll failed', { error: res.error.toJSON() });
  }

  private note(text: string): void {
    if (!this.notes.includes(text)) this.notes.push(text);
    if (this.notes.length > 10) this.notes.shift();
  }

  private take(max: number): DeliveredItem[] {
    const res = collectEvents(this.app.store, this.cursorState, this.filter, max);
    this.cursorState = res.cursor;
    return res.events.map(({ event, cursor }) => ({
      message: {
        ...formatMessage(event.message, this.app.store.getRoom(event.message.rid), this.app.siteUrl),
        event: event.kind,
      },
      cursor: encodeCursor(cursor),
    }));
  }

  /** Waits until at least one matching message is available (or the timeout), then returns up to `max`. */
  async next(options: NextOptions): Promise<NextResult> {
    const max = options.max ?? 50;
    const interval = Math.max(options.intervalMs ?? DEFAULT_POLL_INTERVAL_S * 1000, MIN_POLL_INTERVAL_MS);
    this.pollMaxAgeMs = Math.max(0, interval - 1000);
    const started = Date.now();
    const deadline = started + options.timeoutMs;
    for (;;) {
      const items = this.take(max);
      if (items.length) return { items, timedOut: false, aborted: false };
      if (options.signal?.aborted) return { items, timedOut: false, aborted: true };
      if (Date.now() >= deadline) return { items, timedOut: true, aborted: false };
      await sleep(Math.min(interval, deadline - Date.now()), options.signal);
      if (options.signal?.aborted) return { items: [], timedOut: false, aborted: true };
      await this.pollOnce(options.signal, deadline);
      await options.onPoll?.(Date.now() - started);
    }
  }

  close(): void {
    this.release();
  }
}

/** The `wait_for_messages` tool: one bounded wait, returning the cursor to continue from. */
export async function waitForMessages(
  app: App,
  args: WaitArgs & { timeout_seconds?: number; poll_interval_seconds?: number; max_messages?: number },
  options: { signal?: AbortSignal; onPoll?: (elapsedMs: number, totalMs: number) => void | Promise<void> } = {},
) {
  const timeoutMs = Math.min(Math.max(args.timeout_seconds ?? 300, 0), 3600) * 1000;
  const started = Date.now();
  const waiter = await MessageWaiter.open(app, args, options.signal);
  try {
    const res = await waiter.next({
      timeoutMs: Math.max(0, timeoutMs - (Date.now() - started)),
      intervalMs: (args.poll_interval_seconds ?? DEFAULT_POLL_INTERVAL_S) * 1000,
      max: Math.min(Math.max(args.max_messages ?? 20, 1), 200),
      signal: options.signal,
      onPoll: (elapsed) => options.onPoll?.(elapsed, timeoutMs),
    });
    return {
      count: res.items.length,
      timed_out: res.timedOut,
      waited_seconds: Math.round((Date.now() - started) / 1000),
      cursor: waiter.cursor,
      messages: res.items.map((i) => i.message),
      ...(waiter.notes.length ? { notes: waiter.notes } : {}),
      hint: res.items.length
        ? 'Pass `cursor` to the next wait_for_messages call to get only messages after these.'
        : 'Nothing matched yet. Call again with this `cursor` to keep waiting without missing anything.',
    };
  } finally {
    waiter.close();
  }
}
