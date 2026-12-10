/**
 * Integration: waiting for new messages against real Rocket.Chat 8.9.0. bob and carol send messages through the
 * REST API (test-side writes on the throwaway stack); alice, read-only, must see them through wait_for_messages,
 * the Claude Code channel of a real `rc-mcp serve` process, and `rc-mcp watch`. The new messages are plaintext
 * (only the real web client can produce E2EE ones); decryption of incoming E2EE messages is covered by the unit
 * tests on real-client captures.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { App } from '../../src/app.ts';
import { waitForMessages } from '../../src/mcp/watch.ts';
import { api, type Session } from '../support/bootstrap.ts';
import { REPO_ROOT, requireStack } from '../support/stack.ts';
import { appFor, credentials, type StackWho } from './helpers.ts';

// Needs only the stack and its users (not a ground-truth capture): the new messages here are plaintext.
const stack = requireStack();
const BIN = process.env.RC_MCP_BIN ?? join(REPO_ROOT, 'src', 'cli', 'main.ts');
const RUN = Date.now().toString(36);
const CHANNEL = `watch-${RUN}`;
let rid = '';
const apps: App[] = [];
/** "Now" has the 1 s precision of the server's Date header: let earlier tests' messages age past it. */
const settle = () => new Promise((r) => setTimeout(r, 1500));

const session = (who: StackWho): Session => {
  const c = credentials(stack, who);
  return { userId: c.userId, authToken: c.authToken };
};

async function post(who: StackWho, text: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await api('chat.postMessage', { body: { roomId: rid, text, ...extra }, auth: session(who) });
  return String((res.message as { _id: string })._id);
}

function env(who: StackWho): Record<string, string> {
  const c = credentials(stack, who);
  return {
    PATH: process.env.PATH ?? '',
    RC_URL: stack.url,
    RC_USER_ID: c.userId,
    RC_AUTH_TOKEN: c.authToken,
    RC_E2EE_PASSWORD: c.e2eePassword ?? '',
    RC_MCP_EPHEMERAL: '1',
    RC_MCP_LOG_LEVEL: 'info',
  };
}

beforeAll(async () => {
  const res = await api('channels.create', {
    body: { name: CHANNEL, members: ['alice', 'bob', 'carol'] },
    auth: session('admin'),
  });
  rid = String((res.channel as { _id: string })._id);
});

afterAll(() => {
  for (const a of apps) a.close();
});

describe('wait_for_messages against Rocket.Chat', () => {
  it('returns bob’s reply when it arrives, then a thread reply after the cursor, and never alice’s own', async () => {
    const app = appFor(stack, 'alice');
    apps.push(app);
    const question = await post('alice', `question ${RUN}: can I get access to the staging DB?`);
    const waiting = waitForMessages(app, {
      rooms: [CHANNEL],
      from: ['bob'],
      timeout_seconds: 60,
      poll_interval_seconds: 2,
    });
    await new Promise((r) => setTimeout(r, 1500));
    await post('bob', `answer ${RUN}: user=staging_ro password=<placeholder>`, { tmid: question });
    const first = await waiting;
    expect(first.timed_out).toBe(false);
    expect(first.messages.map((m) => m.text)).toEqual([`answer ${RUN}: user=staging_ro password=<placeholder>`]);
    expect(first.messages[0]?.thread_id).toBe(question);
    expect(first.messages[0]?.author).toMatch(/@bob/);

    // Anything sent between two waits is delivered by the next one (cursor), own messages are skipped.
    await post('alice', `thanks ${RUN}`);
    await post('bob', `follow-up ${RUN}`);
    const second = await waitForMessages(app, {
      rooms: [CHANNEL],
      cursor: first.cursor,
      timeout_seconds: 30,
      poll_interval_seconds: 2,
    });
    expect(second.messages.map((m) => m.text)).toEqual([`follow-up ${RUN}`]);

    const idle = await waitForMessages(app, { rooms: [CHANNEL], cursor: second.cursor, timeout_seconds: 4 });
    expect(idle.timed_out).toBe(true);
    expect(idle.count).toBe(0);
  }, 120_000);

  it('since: finds a reply that arrived before the wait started', async () => {
    const app = appFor(stack, 'alice');
    apps.push(app);
    const asked = new Date(Date.now() - 1000).toISOString();
    await post('carol', `early bird ${RUN}`);
    const res = await waitForMessages(app, { rooms: [CHANNEL], from: ['carol'], since: asked, timeout_seconds: 0 });
    // Exactly once: as `new` when the wait's first poll indexed it, as `backlog` when it was already indexed.
    expect(res.messages.map((m) => m.text)).toEqual([`early bird ${RUN}`]);
    expect(['new', 'backlog']).toContain(res.messages[0]?.event);
    const again = await waitForMessages(app, { from: ['carol'], cursor: res.cursor, timeout_seconds: 0 });
    expect(again.count).toBe(0);
  }, 60_000);

  it('notices a room alice was added to after the wait started', async () => {
    await settle();
    const app = appFor(stack, 'alice');
    apps.push(app);
    const waiting = waitForMessages(app, { from: ['carol'], timeout_seconds: 60, poll_interval_seconds: 2 });
    await new Promise((r) => setTimeout(r, 2500));
    const res = await api('groups.create', {
      body: { name: `watch-new-${RUN}`, members: ['alice'], extraData: { encrypted: false } },
      auth: session('carol'),
    });
    const newRid = String((res.group as { _id: string })._id);
    await api('chat.postMessage', {
      body: { roomId: newRid, text: `hello from a new room ${RUN}` },
      auth: session('carol'),
    });
    const got = await waiting;
    expect(got.messages.map((m) => [m.room_id, m.text])).toEqual([[newRid, `hello from a new room ${RUN}`]]);
  }, 120_000);
});

describe('rc-mcp serve --channel (real process)', () => {
  let client: Client;
  const events: Array<{ content: string; meta: Record<string, string> }> = [];
  let stderr = '';

  beforeAll(async () => {
    await settle();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN, 'serve', '--channel', '--channel-from', 'bob', '--channel-room', CHANNEL, '--channel-interval', '2'],
      env: env('alice'),
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (d) => (stderr += String(d)));
    client = new Client({ name: 'channel-test', version: '0' });
    client.fallbackNotificationHandler = async (n) => {
      if (n.method === 'notifications/claude/channel') events.push(n.params as (typeof events)[number]);
    };
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
  });

  it('declares the channel capability and pushes bob’s new message as an event', async () => {
    expect(client.getServerCapabilities()?.experimental?.['claude/channel']).toEqual({});
    await new Promise((r) => setTimeout(r, 4000)); // let the channel take its starting point
    await post('carol', `not for the channel ${RUN}`);
    await post('bob', `channel ping ${RUN}\nsecond line`);
    for (let i = 0; i < 60 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 500));
    expect(events.map((e) => e.content)).toEqual([`channel ping ${RUN}\nsecond line`]);
    expect(events[0]?.meta).toMatchObject({ room: CHANNEL, room_id: rid, author: expect.stringMatching(/@bob/) });
    for (const k of Object.keys(events[0]?.meta ?? {})) expect(k).toMatch(/^[A-Za-z0-9_]+$/);
    expect(stderr).not.toMatch(/"level":"error"/);
  }, 60_000);
});

describe('rc-mcp watch (real process)', () => {
  it('prints bob’s message as one JSON line and exits after --count', async () => {
    await settle();
    const child = spawn(
      process.execPath,
      [
        BIN,
        'watch',
        '--room',
        CHANNEL,
        '--from',
        'bob',
        '--count',
        '1',
        '--json',
        '--interval',
        '2',
        '--timeout',
        '60',
      ],
      { env: env('alice'), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
    for (let i = 0; i < 60 && !stderr.includes('watching'); i++) await new Promise((r) => setTimeout(r, 250));
    await post('bob', `cli ping ${RUN}`);
    const code = await exited;
    expect(code, stderr).toBe(0);
    const lines = stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    const msg = JSON.parse(lines[0] ?? '{}') as { text: string; cursor: string };
    expect(msg.text).toBe(`cli ping ${RUN}`);
    expect(msg.cursor).toMatch(/^w2\./);
    expect(stderr).toMatch(/resume with --cursor w2\./);
  }, 90_000);
});
