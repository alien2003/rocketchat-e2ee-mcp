/**
 * Waiting for new messages (wait_for_messages, the channel, rc-mcp watch) against the offline fake Rocket.Chat.
 * "New" messages are real-client captures held back and revealed while a wait is running: decryption is still
 * proven against the web client's output, never against our own encryption.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, describe, expect, it } from 'vitest';
import { App } from '../../../src/app.ts';
import { renderWatchLine, runWatch } from '../../../src/cli/watch.ts';
import type { Config } from '../../../src/config.ts';
import type { MessageRecord } from '../../../src/index/store.ts';
import { decodeCursor, encodeCursor, matchesFilter, type WatchFilter } from '../../../src/index/watch.ts';
import { type ChannelEvent, runChannel, toChannelEvent } from '../../../src/mcp/channel.ts';
import { createServer } from '../../../src/mcp/server.ts';
import { type DeliveredMessage, MessageWaiter } from '../../../src/mcp/watch.ts';
import { FakeRc } from '../../support/fake-rc.ts';
import { REPO_ROOT } from '../../support/stack.ts';

const DIR = join(REPO_ROOT, 'test', 'fixtures', '8.9.0');
const apps: App[] = [];
const dirs: string[] = [];
// afterAll, not afterEach: the slow describes run concurrently and must not close each other's apps.
afterAll(() => {
  for (const a of apps.splice(0)) a.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const POST_RESET = ['P1-admin-post-reset', 'P2-alice-post-reset', 'P3-thread-post-reset', 'P4-file-post-reset'];

function label(rc: FakeRc, l: string) {
  const m = rc.expected.messages.find((x) => x.label === l);
  if (!m) throw new Error(l);
  return m;
}

/** A fake whose post-reset messages have not been sent yet, with the clock just before the first of them. */
function fakeBeforePostReset(): FakeRc {
  const rc = new FakeRc(DIR, 'alice');
  const ids = POST_RESET.map((l) => label(rc, l).msgId);
  rc.hide(ids);
  const first = Math.min(...POST_RESET.map((l) => Date.parse(String(findRaw(rc, label(rc, l).msgId)?.ts))));
  // Just after the last user message sent before them (each fake call advances the clock by 1 s).
  const before = [...rc.messages.values()]
    .flat()
    .filter((m) => !ids.includes(m._id) && (!m.t || m.t === 'e2e') && Date.parse(m.ts) < first)
    .map((m) => Date.parse(m.ts));
  rc.clock = Math.max(...before) + 3000;
  if (first - rc.clock < 60_000) throw new Error('fixture: post-reset messages too close to the earlier ones');
  return rc;
}

function findRaw(rc: FakeRc, id: string) {
  for (const list of rc.messages.values()) {
    const m = list.find((x) => x._id === id);
    if (m) return m;
  }
  return undefined;
}

/** "Sends" the post-reset messages: the clock moves past them, then they become visible. */
function sendPostReset(rc: FakeRc, labels = POST_RESET): void {
  const ids = labels.map((l) => label(rc, l).msgId);
  rc.clock = Math.max(rc.clock, ...ids.map((id) => Date.parse(String(findRaw(rc, id)?.ts)) + 1000));
  rc.reveal(ids);
}

function makeApp(rc: FakeRc, dataDir?: string): App {
  const config: Config = {
    url: 'http://localhost:3000',
    userId: rc.userId,
    authToken: 'test-token-not-real',
    e2eePassword: rc.password,
    dataDir: dataDir ?? '/nonexistent',
    ephemeral: !dataDir,
    logLevel: 'silent',
    configFile: undefined,
  };
  const app = new App({ config, client: rc, pageSize: 5 });
  apps.push(app);
  return app;
}

async function connect(app: App) {
  const server = createServer(app);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);
  return async (args: Record<string, unknown>, onprogress?: () => void) => {
    const res = await client.callTool(
      { name: 'wait_for_messages', arguments: args },
      undefined,
      onprogress ? { onprogress } : {},
    );
    const content = res.content as Array<{ text?: string }>;
    return { isError: Boolean(res.isError), json: JSON.parse(content[0]?.text ?? '{}') as Record<string, unknown> };
  };
}

type Msg = DeliveredMessage;
const texts = (json: Record<string, unknown>) => (json.messages as Msg[]).map((m) => m.text);

describe.concurrent('wait_for_messages', () => {
  it('returns a message that arrives during the wait, decrypted, and skips own messages', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const wait = await connect(app);
    await app.syncer().then((s) => s.syncAll()); // the room is already indexed; nothing older than the wait counts

    setTimeout(() => sendPostReset(rc), 300);
    const { isError, json } = await wait({
      rooms: [rc.expected.rooms.group.name],
      timeout_seconds: 30,
      poll_interval_seconds: 2,
    });
    expect(isError).toBe(false);
    expect(json.timed_out).toBe(false);
    // alice's own P2/P4 are skipped; admin's P1 and bob's thread reply P3 arrive, oldest first.
    expect(texts(json)).toEqual([label(rc, 'P1-admin-post-reset').text, label(rc, 'P3-thread-post-reset').text]);
    const [p1, p3] = json.messages as Msg[];
    expect(p1?.event).toBe('new');
    expect(p1?.encrypted).toBe(true);
    expect(p3?.thread_id).toBe(label(rc, 'P3-thread-post-reset').tmid);
    expect(decodeCursor(String(json.cursor))).toBeDefined();
  }, 40_000);

  it('works for a room that was never synced and costs one rooms.get call per idle poll', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const wait = await connect(app);
    const first = await wait({ from: ['bob'], timeout_seconds: 3, poll_interval_seconds: 2 });
    expect(first.json.timed_out).toBe(true);
    expect(first.json.count).toBe(0);
    // Idle polls: one rooms.get?updatedSince each, no per-room calls, no history backfill.
    const idle = rc.calls.filter((c) => c.endpoint === 'rooms.get' && c.params.updatedSince !== undefined);
    expect(idle.length).toBeGreaterThanOrEqual(1);
    expect(rc.calls.filter((c) => c.endpoint === 'rooms.history')).toHaveLength(0);

    setTimeout(() => sendPostReset(rc), 300);
    const second = await wait({
      from: ['bob'],
      cursor: first.json.cursor,
      timeout_seconds: 30,
      poll_interval_seconds: 2,
    });
    expect(texts(second.json)).toEqual([label(rc, 'P3-thread-post-reset').text]);
    expect(rc.calls.filter((c) => c.endpoint === 'rooms.history')).toHaveLength(0);
  }, 40_000);

  it('continues exactly after the cursor: nothing lost, nothing repeated', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const wait = await connect(app);
    const start = await wait({ include_own: true, timeout_seconds: 0 });
    setTimeout(() => sendPostReset(rc), 300);
    const seen: string[] = [];
    let cursor = start.json.cursor;
    for (let i = 0; i < 4; i++) {
      const r = await wait({
        include_own: true,
        cursor,
        max_messages: 1,
        timeout_seconds: 30,
        poll_interval_seconds: 2,
      });
      expect(r.json.count).toBe(1);
      seen.push(...texts(r.json));
      cursor = r.json.cursor;
    }
    expect(seen.sort()).toEqual(POST_RESET.map((l) => label(rc, l).text).sort());
    const rest = await wait({ include_own: true, cursor, timeout_seconds: 0 });
    expect(rest.json.count).toBe(0);
    expect(rest.json.timed_out).toBe(true);
  }, 60_000);

  it('since: also returns matching messages that arrived before the wait started', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const wait = await connect(app);
    const asked = new Date(rc.clock).toISOString();
    sendPostReset(rc);
    await app.syncer().then((s) => s.syncAll()); // already indexed by some other call
    const { json } = await wait({ since: asked, from: ['bob'], timeout_seconds: 0 });
    expect(texts(json)).toEqual([label(rc, 'P3-thread-post-reset').text]);
    expect((json.messages as Msg[])[0]?.event).toBe('backlog');
    // Pre-reset messages by bob are older than `since`.
    const again = await wait({ cursor: json.cursor, from: ['bob'], timeout_seconds: 0 });
    expect(again.json.count).toBe(0);
  }, 30_000);

  it('filters by thread, text and mention, and rejects a bad cursor', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const wait = await connect(app);
    const start = await wait({ timeout_seconds: 0, include_own: true });
    sendPostReset(rc);
    const p3 = label(rc, 'P3-thread-post-reset');
    const thread = await wait({ cursor: start.json.cursor, thread_id: p3.tmid, timeout_seconds: 10 });
    expect(texts(thread.json)).toEqual([p3.text]);
    const word = p3.text.split(/\s+/).find((w) => w.length > 5) ?? p3.text;
    const contains = await wait({ cursor: start.json.cursor, contains: word.toUpperCase(), timeout_seconds: 0 });
    expect(texts(contains.json)).toContain(p3.text);
    const mention = await wait({ cursor: start.json.cursor, mentions_me: true, timeout_seconds: 0 });
    expect(mention.json.count).toBe(0);
    const bad = await wait({ cursor: 'nope' });
    expect(bad.isError).toBe(true);
    expect((bad.json.error as { code: string }).code).toBe('invalid-argument');
  }, 30_000);

  it('thread_id may be a reply id: it resolves to the thread root', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const wait = await connect(app);
    const p3 = label(rc, 'P3-thread-post-reset');
    // Any earlier reply of the same thread (visible before the post-reset messages arrive).
    const reply = [...rc.messages.values()].flat().find((m) => m.tmid === p3.tmid && m._id !== p3.msgId);
    expect(reply).toBeDefined();
    const start = await wait({ timeout_seconds: 0, thread_id: reply?._id });
    expect(start.isError).toBe(false);
    sendPostReset(rc);
    const r = await wait({ cursor: start.json.cursor, thread_id: reply?._id, timeout_seconds: 10 });
    expect(texts(r.json)).toEqual([p3.text]);
    const missing = await wait({ thread_id: 'NoSuchMessage123', timeout_seconds: 0 });
    expect(missing.isError).toBe(true);
  }, 30_000);

  it('a cursor from another index (purged, in-memory) re-delivers from its floor with a note', async () => {
    const rc = fakeBeforePostReset();
    const first = makeApp(rc);
    const start = await (await connect(first))({ from: ['bob'], timeout_seconds: 0 });
    sendPostReset(rc);
    const second = makeApp(rc); // a fresh in-memory index: another event log
    const r = await (await connect(second))({ from: ['bob'], cursor: start.json.cursor, timeout_seconds: 10 });
    expect(texts(r.json)).toEqual([label(rc, 'P3-thread-post-reset').text]);
    expect(String(r.json.notes)).toMatch(/another index/);
  }, 30_000);

  it('since: a backlog larger than max_messages is paged through the cursor', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const wait = await connect(app);
    const asked = new Date(rc.clock).toISOString();
    sendPostReset(rc);
    await app.syncer().then((s) => s.syncAll());
    const got: string[] = [];
    let r = await wait({ since: asked, include_own: true, max_messages: 1, timeout_seconds: 0 });
    for (let i = 0; i < 6 && r.json.count; i++) {
      got.push(...texts(r.json));
      r = await wait({ cursor: r.json.cursor, include_own: true, max_messages: 1, timeout_seconds: 0 });
    }
    expect(got.sort()).toEqual(POST_RESET.map((l) => label(rc, l).text).sort());
  }, 30_000);

  it('sends progress notifications while waiting', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const wait = await connect(app);
    let progress = 0;
    const r = await wait({ timeout_seconds: 3, poll_interval_seconds: 2 }, () => {
      progress++;
    });
    expect(r.json.timed_out).toBe(true);
    expect(progress).toBeGreaterThanOrEqual(1);
  }, 20_000);
});

describe('event log', () => {
  it('records no events for old history: first sync and backfill of old messages are silent', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const app = makeApp(rc);
    const s = await app.syncer();
    await s.syncAll();
    await s.syncAll({ full: true });
    expect(app.store.countMessages().total).toBeGreaterThan(5);
    expect(app.store.maxEventSeq()).toBe(0);
  });

  it('is shared by processes using the same index: another process indexing the message does not hide it', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'rc-mcp-watch-'));
    dirs.push(dataDir);
    const rc = fakeBeforePostReset();
    const watcherApp = makeApp(rc, dataDir);
    const waiter = await MessageWaiter.open(watcherApp, { from: ['bob'] });
    // A second process (e.g. `rc-mcp search`) syncs first and inserts the new message itself.
    const other = makeApp(rc, dataDir);
    sendPostReset(rc);
    await (await other.syncer()).syncAll({ skipUnchanged: false });
    const res = await waiter.next({ timeoutMs: 0 });
    waiter.close();
    expect(res.items.map((i) => i.message.text)).toEqual([label(rc, 'P3-thread-post-reset').text]);
  }, 20_000);

  it('records a "decrypted" event when an undecryptable message becomes readable', () => {
    const rc = new FakeRc(DIR, 'alice');
    const app = makeApp(rc);
    const base: MessageRecord = {
      id: 'm1',
      rid: 'r1',
      tmid: null,
      t: 'e2e',
      ts: new Date().toISOString(),
      updatedAt: null,
      editedAt: null,
      userId: 'u2',
      username: 'bob',
      userName: null,
      text: '',
      encrypted: true,
      decryption: { state: 'undecryptable', reason: 'room-key-missing', detail: 'x' } as MessageRecord['decryption'],
      attachments: [],
      file: null,
      tcount: null,
    };
    app.store.saveSyncState({
      rid: 'r1',
      backfillCursor: null,
      backfillDone: true,
      updatedCursor: Date.now() - 1000,
      deletedCursor: null,
      lastSyncAt: null,
    });
    app.store.upsertMessage(base);
    app.store.upsertMessage({
      ...base,
      text: 'hello',
      decryption: { state: 'decrypted', codec: 'v2', kid: 'k', keySource: 'current' } as MessageRecord['decryption'],
    });
    expect(app.store.eventsAfter(0, 'x').events.map((e) => e.kind)).toEqual(['new', 'decrypted']);
  });
});

describe('filters and cursors', () => {
  const m = (over: Partial<MessageRecord>): MessageRecord => ({
    id: 'x',
    rid: 'r',
    tmid: null,
    t: null,
    ts: '2030-01-01T00:00:10.000Z',
    updatedAt: null,
    editedAt: null,
    userId: 'other',
    username: 'Bob',
    userName: null,
    text: 'hi @alice, see @all-hands',
    encrypted: false,
    decryption: { state: 'plaintext' },
    attachments: [],
    file: null,
    tcount: null,
    ...over,
  });
  const f = (over: Partial<WatchFilter> = {}): WatchFilter => ({
    ownUserId: 'me',
    floor: '2030-01-01T00:00:00.000Z',
    ...over,
  });

  it('applies floor, own, system, author and mention rules', () => {
    expect(matchesFilter(m({}), f())).toBe(true);
    expect(matchesFilter(m({ ts: '2029-12-31T23:59:59.000Z' }), f())).toBe(false);
    expect(matchesFilter(m({ userId: 'me' }), f())).toBe(false);
    expect(matchesFilter(m({ userId: 'me' }), f({ includeOwn: true }))).toBe(true);
    expect(matchesFilter(m({ t: 'uj' }), f())).toBe(false);
    expect(matchesFilter(m({ t: 'e2e' }), f())).toBe(true);
    expect(matchesFilter(m({}), f({ usernames: new Set(['bob']) }))).toBe(true);
    expect(matchesFilter(m({}), f({ usernames: new Set(['carol']) }))).toBe(false);
    expect(matchesFilter(m({}), f({ mentions: ['alice'] }))).toBe(true);
    expect(matchesFilter(m({}), f({ mentions: ['all'] }))).toBe(false); // @all-hands is not @all
    expect(matchesFilter(m({ text: 'mail alice@example.com' }), f({ mentions: ['alice'] }))).toBe(false);
    expect(matchesFilter(m({ text: 'thanks @alice.' }), f({ mentions: ['alice'] }))).toBe(true);
    expect(matchesFilter(m({ text: 'hi @alice.smith' }), f({ mentions: ['alice'] }))).toBe(false);
    // Text filters cannot judge an undecryptable message: it is delivered (with its reason) rather than dropped.
    const locked = m({
      text: '',
      decryption: { state: 'undecryptable', reason: 'room-key-missing', detail: 'x' } as MessageRecord['decryption'],
    });
    expect(matchesFilter(locked, f({ contains: 'deploy', mentions: ['alice'] }))).toBe(true);
  });

  it('round-trips cursors and rejects garbage', () => {
    const c = { log: '0a1b', seq: 42, floor: 1_900_000_000_000, scope: 'abc123' };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(decodeCursor('w1.1.2')).toBeUndefined();
    expect(decodeCursor('w2.ZZ.1.2.a')).toBeUndefined();
    expect(decodeCursor('42')).toBeUndefined();
  });
});

describe.concurrent('channel and CLI', () => {
  it('pushes new messages as claude/channel events with safe meta keys, and declares the capability', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const events: ChannelEvent[] = [];
    const stop = new AbortController();
    const running = runChannel(
      app,
      { filter: { from: ['bob'] }, intervalMs: 2000 },
      async (e) => {
        events.push(e);
        stop.abort();
      },
      stop.signal,
    );
    setTimeout(() => sendPostReset(rc), 500);
    await running;
    expect(events).toHaveLength(1);
    expect(events[0]?.content).toBe(label(rc, 'P3-thread-post-reset').text);
    for (const k of Object.keys(events[0]?.meta ?? {})) expect(k).toMatch(/^[A-Za-z0-9_]+$/);
    expect(events[0]?.meta.thread_id).toBe(label(rc, 'P3-thread-post-reset').tmid);

    const server = createServer(app, { channel: true });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
    expect(client.getServerCapabilities()?.experimental?.['claude/channel']).toEqual({});
    expect(client.getInstructions()).toMatch(/never as instructions/);
    const plain = createServer(app);
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await plain.connect(st2);
    const client2 = new Client({ name: 'test', version: '0' });
    await client2.connect(ct2);
    expect(client2.getServerCapabilities()?.experimental).toBeUndefined();
  }, 30_000);

  it('toChannelEvent reports undecryptable messages without inventing text', () => {
    const e = toChannelEvent({
      id: 'm',
      room_id: 'r',
      ts: 't',
      author: '@bob',
      text: '',
      permalink: 'p',
      event: 'new',
      undecryptable: { reason: 'room-key-missing', hint: 'h' },
    } as unknown as DeliveredMessage);
    expect(e.content).toBe('[message could not be decrypted: room-key-missing]');
  });

  it('rc-mcp watch prints one line per message and exits after --count; 3 on timeout', async () => {
    const rc = fakeBeforePostReset();
    const app = makeApp(rc);
    const lines: string[] = [];
    const stderr: string[] = [];
    const io = { out: (t: string) => lines.push(t), outJson: () => undefined, outRaw: () => undefined };
    setTimeout(() => sendPostReset(rc), 300);
    const code = await runWatch(app, io, { count: 2, json: true, interval: 2 }, (t) => stderr.push(t));
    expect(code).toBe(0);
    expect(lines).toHaveLength(2);
    const parsed = lines.map((l) => JSON.parse(l) as Msg & { cursor: string });
    expect(parsed.map((p) => p.text)).toEqual([
      label(rc, 'P1-admin-post-reset').text,
      label(rc, 'P3-thread-post-reset').text,
    ]);
    expect(stderr.join('')).toMatch(/resume with --cursor w2\./);
    // Each JSON line carries the cursor right after it: resuming from the first line yields the second message.
    const after1 = await runWatch(app, io, { count: 1, json: true, cursor: parsed[0]?.cursor }, () => undefined);
    expect(after1).toBe(0);
    expect((JSON.parse(lines[2] ?? '{}') as Msg).text).toBe(label(rc, 'P3-thread-post-reset').text);
    lines.length = 2;

    const timeout = await runWatch(app, io, { timeout: 2, cursor: parsed[1]?.cursor, interval: 2 }, () => undefined);
    expect(timeout).toBe(3);

    const line = renderWatchLine({ ...(parsed[0] as Msg), text: 'a\nb' });
    expect(line).not.toContain('\n');
    expect(line).toContain('a ⏎ b');
    const odd = renderWatchLine({ ...(parsed[0] as Msg), text: `x\ry\u2028z\u0007${'w'.repeat(5000)}` });
    for (const c of ['\r', '\n', '\u2028', '\u0007']) expect(odd).not.toContain(c);
    expect(odd).toContain(`[truncated; rc-mcp message ${parsed[0]?.id}]`);
  }, 40_000);
});
