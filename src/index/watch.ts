/**
 * Watching for new messages (ADR 0005). Polling only, through the same read-only REST endpoints as sync:
 *
 *   every tick         rooms.get?updatedSince=<last check>   (1 call; every new message, thread replies included,
 *                                                             bumps the room's _updatedAt)
 *   per changed room   chat.syncMessages                     (incremental sync, no backfill)
 *   every few minutes  subscriptions.get + rooms.get          (new rooms, newly shared E2EE keys)
 *
 * What is "new" is decided by the index, not by this poller: `IndexStore.upsertMessage` appends to the
 * `message_events` log whenever it inserts a live message, whichever code path or process inserted it. Consumers
 * read the log after a cursor (`seq`), so a message indexed by a concurrent `search` or by another rc-mcp process
 * sharing the index is still delivered once.
 */
import { createLogger } from '../logger.ts';
import type { RcApiError } from '../rc-api/errors.ts';
import type { IndexStore, MessageEvent, MessageRecord, RoomRecord } from './store.ts';
import { LIVE_MARGIN_MS } from './store.ts';
import type { RcReader, Syncer } from './sync.ts';

const log = createLogger({ name: 'watch' });

/** Overlap between consecutive `rooms.get?updatedSince` windows (Date header has 1 s precision, write latency). */
const CHECK_OVERLAP_MS = 10_000;
/** Full room list refresh: picks up new rooms and newly shared keys that do not touch the room document. */
const FULL_REFRESH_MS = 5 * 60_000;
/**
 * How far back a room can be followed. Rocket.Chat purges its deletion log after 30 days and sync.ts restarts a
 * room whose watermark is older than 29 days, so watching never starts further back than this.
 */
export const MAX_LOOKBACK_MS = 28 * 24 * 3600 * 1000;
/** Shortest spacing between two polls, whatever the callers ask for. */
export const MIN_POLL_INTERVAL_MS = 2000;
/** Events kept in the log; older ones are pruned (a cursor below the kept range gets a note). */
const KEEP_EVENTS = 50_000;
const PAGE = 500;

export interface PollResult {
  /** Rooms synced in this poll. */
  synced: number;
  /** Changed rooms still waiting to be synced (outside every active scope, or failed). */
  pending: number;
  errors: string[];
}

/** Message types an agent normally waits for: plain and encrypted user messages. */
const USER_MESSAGE_TYPES = new Set<string | null>([null, '', 'e2e']);

export interface WatchFilter {
  /** Only these rooms (all subscribed rooms when undefined). */
  rids?: Set<string>;
  /** Only messages by these usernames (lower case, without @). */
  usernames?: Set<string>;
  /** Only this thread (root id): the root itself and its replies. */
  threadId?: string;
  /** Case-insensitive substring of the text (lower case). Undecryptable messages pass: their text is unknown. */
  contains?: string;
  /** Only messages mentioning one of these handles (lower case, without @). Undecryptable messages pass. */
  mentions?: string[];
  /** The watching account; its own messages are skipped unless includeOwn. */
  ownUserId: string;
  includeOwn?: boolean;
  /** Also report system messages (joins, topic changes, ...). */
  includeSystem?: boolean;
  /** Messages older than this (ISO) are never reported, e.g. when a stale index catches up. */
  floor: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `@name` as a whole handle: not part of an e-mail address, a longer name (`@all-hands`) or `@bob.smith`. */
export function mentionPattern(handles: string[]): RegExp {
  return new RegExp(
    `(^|[^\\p{L}\\p{N}_.@-])@(${handles.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_-])`,
    'iu',
  );
}

export function matchesFilter(m: MessageRecord, f: WatchFilter): boolean {
  if (m.ts < f.floor) return false;
  if (f.rids && !f.rids.has(m.rid)) return false;
  if (!f.includeOwn && m.userId === f.ownUserId) return false;
  if (!f.includeSystem && !USER_MESSAGE_TYPES.has(m.t)) return false;
  if (f.usernames && !f.usernames.has((m.username ?? '').toLowerCase())) return false;
  if (f.threadId && m.id !== f.threadId && m.tmid !== f.threadId) return false;
  // Text filters cannot judge a message whose text is unknown: deliver it with its undecryptable reason.
  if (m.decryption.state === 'undecryptable') return true;
  const text = m.text.toLowerCase();
  if (f.contains && !text.includes(f.contains)) return false;
  if (f.mentions?.length && !mentionPattern(f.mentions).test(text)) return false;
  return true;
}

export interface WatchCursor {
  /** Identity of the event log the cursor belongs to. */
  log: string;
  /** Last event sequence number already examined. */
  seq: number;
  /** Floor (ms): messages older than this are never reported. */
  floor: number;
  /** The waiter's own id (its `since` backlog events carry it). */
  scope: string;
}

const CURSOR_RE = /^w2\.([0-9a-f]{1,32})\.(\d{1,15})\.(\d{1,15})\.([0-9a-z]{1,16})$/;

export function encodeCursor(c: WatchCursor): string {
  return `w2.${c.log}.${c.seq}.${c.floor}.${c.scope}`;
}

export function decodeCursor(value: string): WatchCursor | undefined {
  const m = CURSOR_RE.exec(value.trim());
  if (!m) return undefined;
  return { log: String(m[1]), seq: Number(m[2]), floor: Number(m[3]), scope: String(m[4]) };
}

export interface CollectedEvent {
  event: MessageEvent;
  /** Cursor right after this event: resuming from it continues with the next one. */
  cursor: WatchCursor;
}

/**
 * Reads the event log after `cursor`, returning up to `max` matching events (each with the cursor right after
 * it) and the advanced cursor. The cursor moves past every examined event (including events of deleted messages
 * and other waiters' backlog), but never past an unreturned match, and never jumps to MAX(seq): another process
 * may append between our reads.
 */
export function collectEvents(
  store: IndexStore,
  cursor: WatchCursor,
  filter: WatchFilter,
  max: number,
): { events: CollectedEvent[]; cursor: WatchCursor } {
  const events: CollectedEvent[] = [];
  let seq = cursor.seq;
  for (;;) {
    const page = store.eventsAfter(seq, cursor.scope, PAGE);
    for (const e of page.events) {
      if (events.length >= max) return { events, cursor: { ...cursor, seq } };
      seq = e.seq;
      if (matchesFilter(e.message, filter)) events.push({ event: e, cursor: { ...cursor, seq } });
    }
    if (events.length >= max) return { events, cursor: { ...cursor, seq } };
    // Every row of this page was examined: rows that were not returned (deleted messages, other scopes) too.
    seq = Math.max(seq, page.lastSeq);
    if (page.examined < PAGE) break;
  }
  return { events, cursor: { ...cursor, seq } };
}

export interface WatcherDeps {
  client: RcReader;
  store: IndexStore;
  syncer: () => Promise<Syncer>;
  /** Current server time (ms), extrapolated from the last response. */
  serverTime?: () => number;
}

/**
 * Keeps followed rooms up to date with as few REST calls as possible. One instance per App, shared by every
 * waiter (MCP calls, the channel, the CLI): a poll that finished recently is reused, concurrent polls are merged,
 * and each waiter registers the rooms it cares about so that changed rooms outside every scope are not synced
 * (they stay pending until someone asks).
 */
export class Watcher {
  private readonly deps: WatcherDeps;
  private checkedAt: number | undefined;
  private fullRefreshAt = 0;
  private readonly dirty = new Set<string>();
  private readonly scopes = new Map<number, { rids: Set<string> | undefined; floor: number }>();
  private nextScope = 1;
  private polling: Promise<PollResult> | undefined;
  private lastPollAt = 0;
  private lastResult: PollResult | undefined;

  constructor(deps: WatcherDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.serverTime?.() ?? this.deps.client.serverNow ?? Date.now();
  }

  /** Registers interest in some rooms (all rooms when `rids` is undefined); returns the unregister function. */
  addScope(rids: string[] | undefined, floorMs: number): () => void {
    const id = this.nextScope++;
    this.scopes.set(id, { rids: rids ? new Set(rids) : undefined, floor: floorMs });
    // Rooms that changed after the floor but have not been synced since must be synced too (for a fresh watcher
    // the first poll's full refresh does this).
    if (this.checkedAt !== undefined && floorMs < this.checkedAt) {
      for (const room of this.deps.store.listRooms()) {
        if ((!rids || rids.includes(room.rid)) && this.isBehind(room, floorMs)) this.dirty.add(room.rid);
      }
    }
    return () => {
      this.scopes.delete(id);
    };
  }

  /** Did the room change after what the index holds (or, for a room not followed yet, after `base`)? */
  private isBehind(room: RoomRecord, base: number): boolean {
    const changedAt = room.updatedAt ? Date.parse(room.updatedAt) : Number.NaN;
    if (!Number.isFinite(changedAt)) return false;
    const cursor = this.deps.store.getSyncState(room.rid)?.updatedCursor;
    return changedAt >= (cursor ?? base) - CHECK_OVERLAP_MS;
  }

  private inScope(rid: string): boolean {
    if (this.scopes.size === 0) return true;
    for (const s of this.scopes.values()) if (!s.rids || s.rids.has(rid)) return true;
    return false;
  }

  /** Oldest instant any active waiter cares about: rooms followed from now on start there. */
  private get floor(): number {
    let floor = this.now();
    for (const s of this.scopes.values()) floor = Math.min(floor, s.floor);
    return floor;
  }

  /**
   * Polls Rocket.Chat once. A poll that finished less than `maxAgeMs` ago is reused (so N waiters with the same
   * interval cost one poll per interval), one already running is joined, and polls are spaced by at least
   * MIN_POLL_INTERVAL_MS.
   */
  poll(options: { maxAgeMs?: number } = {}): Promise<PollResult> {
    if (!this.polling && this.lastResult && Date.now() - this.lastPollAt < (options.maxAgeMs ?? 0)) {
      return Promise.resolve(this.lastResult);
    }
    this.polling ??= (async () => {
      const wait = this.lastPollAt + MIN_POLL_INTERVAL_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        this.lastResult = await this.doPoll();
        return this.lastResult;
      } finally {
        this.lastPollAt = Date.now();
      }
    })().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private async doPoll(): Promise<PollResult> {
    const errors: string[] = [];
    const previous = this.checkedAt;
    if (previous === undefined || Date.now() - this.fullRefreshAt > FULL_REFRESH_MS) {
      await this.fullRefresh(previous);
    } else {
      const res = await this.deps.client.get('rooms.get', {
        updatedSince: new Date(previous - CHECK_OVERLAP_MS).toISOString(),
      });
      const checked = this.now();
      // Every changed room is dirty, known or not: a room this account just joined (or a new DM) becomes known
      // in the full refresh below and is then synced like the others.
      for (const room of res.update) this.dirty.add(room._id);
      if (res.update.some((room) => !this.deps.store.getRoom(room._id))) await this.fullRefresh(previous);
      this.checkedAt = Math.max(this.checkedAt ?? 0, checked);
    }

    const syncer = await this.deps.syncer();
    let synced = 0;
    for (const rid of [...this.dirty]) {
      if (!this.inScope(rid)) continue;
      if (!this.deps.store.getRoom(rid)) {
        this.dirty.delete(rid);
        continue;
      }
      this.follow(rid, this.floor);
      try {
        await syncer.syncRoom(rid, { skipBackfill: true });
        this.dirty.delete(rid);
        synced++;
      } catch (error) {
        const e = error as Partial<RcApiError> & Error;
        errors.push(`${rid}: ${e.message}`);
        log.warn('watch: room sync failed', { rid, error: e.message });
        if (e.code === 'rate-limited' || e.code === 'network' || e.code === 'timeout') break;
      }
    }
    return { synced, pending: this.dirty.size, errors };
  }

  /**
   * Full room list (2 calls). Rooms that changed after `previous` (the last check; first time: the floor) and
   * are behind the index become dirty; newly shared keys decrypt pending messages. Rooms never synced are
   * followed lazily, when they first change, so a large workspace costs nothing up front.
   */
  private async fullRefresh(previous: number | undefined): Promise<void> {
    const syncer = await this.deps.syncer();
    const rooms: RoomRecord[] = await syncer.refreshRooms();
    const checked = this.now();
    const base = previous ?? this.floor;
    for (const room of rooms) {
      if (this.isBehind(room, base)) this.dirty.add(room.rid);
      try {
        const fixed = await syncer.retryPending(room.rid);
        if (fixed) log.info('decrypted pending messages after a key change', { rid: room.rid, count: fixed });
      } catch (error) {
        log.warn('watch: retry of undecryptable messages failed', {
          rid: room.rid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.deps.store.pruneEvents(KEEP_EVENTS);
    this.checkedAt = Math.max(this.checkedAt ?? 0, checked);
    this.fullRefreshAt = Date.now();
  }

  /**
   * Makes sure a room is followed incrementally so that its new messages are recorded as events. A room never
   * synced (or whose watermark is too old to see deletions) starts at `fromMs`, at most MAX_LOOKBACK_MS back;
   * older history is left to the normal backfill.
   */
  private follow(rid: string, fromMs: number): void {
    const store = this.deps.store;
    const now = this.now();
    const state = store.getSyncState(rid);
    if (state?.updatedCursor != null) {
      if (now - state.updatedCursor <= MAX_LOOKBACK_MS) return;
      store.resetRoomMessages(rid);
      log.info('watch: room index too old to update incrementally; restarting it', { rid });
    }
    const start = Math.max(fromMs - LIVE_MARGIN_MS, now - MAX_LOOKBACK_MS);
    const keep = store.getSyncState(rid);
    store.saveSyncState({
      rid,
      backfillCursor: keep?.backfillCursor ?? null,
      backfillDone: keep?.backfillDone ?? false,
      updatedCursor: start,
      deletedCursor: start,
      lastSyncAt: keep?.lastSyncAt ?? null,
    });
  }
}
