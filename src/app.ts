/**
 * Wires config -> REST client -> E2EE session -> index -> syncer. Shared by the MCP server and the CLI.
 * Initialisation is lazy so `serve` answers `initialize` immediately and only talks to Rocket.Chat on demand.
 */
import { join } from 'node:path';
import type { Config } from './config.ts';
import { E2eeSession } from './e2ee/session.ts';
import { openDatabase } from './index/db.ts';
import { IndexStore } from './index/store.ts';
import { Syncer } from './index/sync.ts';
import { Watcher } from './index/watch.ts';
import { createLogger } from './logger.ts';
import { RcClient } from './rc-api/client.ts';
import { RcApiError } from './rc-api/errors.ts';
import type { EndpointResponse } from './rc-api/schemas.ts';

const log = createLogger({ name: 'app' });

/** The REST surface the app needs; RcClient implements it, tests substitute a fake. */
export type RcApi = Pick<RcClient, 'get' | 'serverNow' | 'download' | 'serverInfo'> &
  Partial<Pick<RcClient, 'serverNowAt'>>;

/** After a connectivity failure, read paths skip network work for this long and serve the local index. */
const CIRCUIT_MS = 30_000;
/** `meta` keys for the shared staleness timestamps. */
const ROOMS_REFRESHED_KEY = 'rooms_refreshed_at';
const GLOBAL_SYNC_KEY = 'last_global_sync_at';

export interface AppOptions {
  config: Config;
  client?: RcApi;
  /** Tool calls from an MCP client: fewer retries and shorter waits (the CLI is patient). */
  interactive?: boolean;
  /** rooms.history page size (tests use small pages). */
  pageSize?: number;
}

export type Soft<T> = { ok: true; value: T } | { ok: false; note: string };

/** Errors after which the local index can still answer (stale but useful). */
function isSoftFailure(error: unknown): error is RcApiError {
  return (
    error instanceof RcApiError &&
    ['network', 'timeout', 'server-error', 'unauthorized', 'rate-limited'].includes(error.code)
  );
}

export class App {
  readonly config: Config;
  readonly client: RcApi;
  readonly store: IndexStore;
  readonly dbPath: string | undefined;
  private sessionPromise: Promise<E2eeSession> | undefined;
  private mePromise: Promise<EndpointResponse<'me'>> | undefined;
  private syncerPromise: Promise<Syncer> | undefined;
  private refreshPromise: Promise<void> | undefined;
  private watcherInstance: Watcher | undefined;
  private readonly pageSize: number | undefined;
  private ownRoomsRefreshedAt = 0;
  private failureAt = 0;
  private lastFailure: string | undefined;

  constructor(options: AppOptions) {
    this.config = options.config;
    this.client =
      options.client ??
      new RcClient({
        url: options.config.url,
        userId: options.config.userId,
        authToken: options.config.authToken,
        ...(options.interactive ? { timeoutMs: 20_000, maxRetries: 2, maxRateLimitWaitMs: 45_000 } : {}),
      });
    this.pageSize = options.pageSize;
    const { db, path } = openDatabase({ dataDir: options.config.dataDir, ephemeral: options.config.ephemeral });
    this.store = new IndexStore(db);
    this.dbPath = path;
  }

  /**
   * When the room list was last refreshed and when every room was last synced, in epoch ms. Stored in the index
   * (not in memory) so separate processes sharing it, such as consecutive CLI commands and the MCP server, do not
   * each repeat the same REST calls and run into Rocket.Chat's rate limits. A value in the future (clock skew) is
   * ignored.
   */
  private get sharedRoomsRefreshedAt(): number {
    const ms = Number(this.store.getMeta(ROOMS_REFRESHED_KEY) ?? 0) || 0;
    return ms > Date.now() ? 0 : ms;
  }

  /**
   * When the room list counts as fresh for this process. The syncer caches subscriptions (and with them the room
   * keys) per process, and only its own refresh reloads that cache. So once this process has refreshed, its own
   * time decides; the shared time only lets a new process (a CLI command) skip its first refresh. Otherwise CLI
   * commands run every minute would keep a long-running server on a stale key cache.
   */
  private get roomsRefreshedAt(): number {
    return this.ownRoomsRefreshedAt || this.sharedRoomsRefreshedAt;
  }

  private markRoomsRefreshed(ms: number): void {
    if (ms > this.ownRoomsRefreshedAt) this.ownRoomsRefreshedAt = ms;
    if (ms > this.sharedRoomsRefreshedAt) this.store.setMeta(ROOMS_REFRESHED_KEY, String(ms));
  }

  /** Records a finished sync of all rooms that started at `startedAt`; it refreshed the room list first. */
  recordGlobalSync(startedAt: number): void {
    this.lastGlobalSyncAt = startedAt;
    this.markRoomsRefreshed(startedAt);
  }

  get lastGlobalSyncAt(): number {
    const ms = Number(this.store.getMeta(GLOBAL_SYNC_KEY) ?? 0) || 0;
    return ms > Date.now() ? 0 : ms;
  }

  set lastGlobalSyncAt(ms: number) {
    this.store.setMeta(GLOBAL_SYNC_KEY, String(ms));
  }

  get siteUrl(): string {
    return this.config.url;
  }

  get filesDir(): string {
    return join(this.config.dataDir, 'files');
  }

  me(): Promise<EndpointResponse<'me'>> {
    this.mePromise ??= this.client.get('me').catch((error: unknown) => {
      this.mePromise = undefined;
      throw error;
    });
    return this.mePromise;
  }

  /** Unlocks E2EE once. Rejects only for REST failures; E2EE problems are reported via `session.state`. */
  session(): Promise<E2eeSession> {
    this.sessionPromise ??= (async () => {
      const keys = await this.client.get('e2e.fetchMyKeys');
      const session = await E2eeSession.open({ userId: this.config.userId, password: this.config.e2eePassword, keys });
      if (session.state.status === 'unavailable') {
        log.warn('E2EE unavailable; encrypted rooms will be listed but not decrypted', {
          reason: session.state.reason,
        });
      }
      return session;
    })().catch((error: unknown) => {
      this.sessionPromise = undefined;
      throw error;
    });
    return this.sessionPromise;
  }

  syncer(): Promise<Syncer> {
    this.syncerPromise ??= this.session()
      .then((session) => new Syncer(this.client, session, this.store, this.pageSize ? { pageSize: this.pageSize } : {}))
      .catch((error: unknown) => {
        this.syncerPromise = undefined;
        throw error;
      });
    return this.syncerPromise;
  }

  /**
   * Best estimate of the server's current time: the last `Date` header plus the time elapsed locally since it was
   * received (a lower bound of the true server time; the header has 1 s precision). Local clock when unknown.
   */
  serverTime(): number {
    const at = this.client.serverNowAt;
    const server = this.client.serverNow;
    if (server === undefined) return Date.now();
    return at === undefined ? server : server + Math.max(0, Date.now() - at);
  }

  /** The shared new-message poller (one per App, so concurrent waiters share REST calls). */
  watcher(): Watcher {
    this.watcherInstance ??= new Watcher({
      client: this.client,
      store: this.store,
      syncer: () => this.syncer(),
      serverTime: () => this.serverTime(),
    });
    return this.watcherInstance;
  }

  /** Refreshes the room list (2 REST calls) unless done within `maxAgeMs`; concurrent callers share one refresh. */
  refreshRooms(maxAgeMs = 60_000): Promise<void> {
    if (Date.now() - this.roomsRefreshedAt < maxAgeMs && this.store.listRooms().length > 0) {
      // Skipped on another process's refresh: from now on this process keeps its own schedule (also when its own
      // first refresh failed), so the shared time cannot postpone its refreshes forever.
      this.ownRoomsRefreshedAt ||= this.sharedRoomsRefreshedAt;
      return Promise.resolve();
    }
    this.refreshPromise ??= (async () => {
      const started = Date.now();
      await (await this.syncer()).refreshRooms();
      this.markRoomsRefreshed(started);
    })().finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  /**
   * Runs optional network work for a read path. When Rocket.Chat is unreachable (or the token stopped working)
   * and the local index can still answer, returns a note instead of throwing, and skips further network work
   * for a short while so every call does not wait for timeouts.
   */
  async soft<T>(what: string, fn: () => Promise<T>): Promise<Soft<T>> {
    if (Date.now() - this.failureAt < CIRCUIT_MS) {
      return {
        ok: false,
        note: `skipped ${what}: Rocket.Chat was unreachable (${this.lastFailure}); results come from the local index and may be stale`,
      };
    }
    try {
      return { ok: true, value: await fn() };
    } catch (error) {
      if (!isSoftFailure(error)) throw error;
      this.failureAt = Date.now();
      this.lastFailure = `${error.code}: ${error.message}`;
      log.warn('serving from the local index', { what, error: error.toJSON() });
      return {
        ok: false,
        note: `could not ${what} (${error.code}: ${error.message}); results come from the local index and may be stale`,
      };
    }
  }

  /** True when the local index has rooms to answer from even if Rocket.Chat is unreachable. */
  get hasLocalData(): boolean {
    return this.store.listRooms().length > 0;
  }

  close(): void {
    this.store.close();
  }
}
