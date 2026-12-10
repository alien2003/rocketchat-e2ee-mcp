/**
 * The CLI commands, driven through the real commander program (`buildProgram`) against the offline fake
 * Rocket.Chat built from the committed real-client fixtures.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { type Command, CommanderError } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../../src/app.ts';
import { buildProgram, closest } from '../../../src/cli/program.ts';
import { forCli, renderMessage, shellArg } from '../../../src/cli/render.ts';
import type { Config } from '../../../src/config.ts';
import { createServer } from '../../../src/mcp/server.ts';
import { FakeRc } from '../../support/fake-rc.ts';
import { REPO_ROOT } from '../../support/stack.ts';

const DIR = join(REPO_ROOT, 'test', 'fixtures', '8.9.0');
const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'rc-mcp-cli-'));
  tmpDirs.push(d);
  return d;
}

class Exit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

interface CliOptions {
  rc?: FakeRc;
  password?: string | null;
  /** A persistent data dir (default: ephemeral, in-memory index). */
  dataDir?: string;
}

function configFor(rc: FakeRc, opts: CliOptions): Config {
  return {
    url: 'http://localhost:3000',
    userId: rc.userId,
    authToken: 'test-token-not-real',
    e2eePassword: opts.password === null ? undefined : (opts.password ?? rc.password),
    dataDir: opts.dataDir ?? '/nonexistent',
    ephemeral: !opts.dataDir,
    logLevel: 'silent',
    configFile: undefined,
  };
}

function overrideAll(cmd: Command, sink: { out: string[]; err: string[] }): void {
  cmd.exitOverride();
  cmd.configureOutput({ writeOut: (s) => sink.out.push(s), writeErr: (s) => sink.err.push(s) });
  for (const sub of cmd.commands) overrideAll(sub, sink);
}

/** Runs one CLI invocation, like a separate `rc-mcp` process (a fresh App per command). */
async function cli(argv: string[], opts: CliOptions = {}) {
  const rc = opts.rc ?? new FakeRc(DIR, 'alice');
  const sink = { out: [] as string[], err: [] as string[] };
  const raw: Buffer[] = [];
  let exitCode = 0;
  const program = buildProgram({
    makeApp: () => new App({ config: configFor(rc, opts), client: rc }),
    loadConfig: () => configFor(rc, opts),
    output: async () => ({
      out: (t) => sink.out.push(t.endsWith('\n') ? t : `${t}\n`),
      outJson: (d) => sink.out.push(`${JSON.stringify(d, null, 2)}\n`),
      outRaw: (b) => {
        raw.push(Buffer.from(b));
        sink.out.push(Buffer.from(b).toString('utf8'));
      },
    }),
    stderr: (t) => sink.err.push(t),
    exit: (code) => {
      throw new Exit(code);
    },
    setExitCode: (code) => {
      exitCode = code;
    },
    stdinIsTTY: false,
  });
  overrideAll(program, sink);
  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof Exit) exitCode = error.code;
    else if (error instanceof CommanderError) exitCode = error.exitCode;
    else throw error;
  }
  const stdout = sink.out.join('');
  return {
    rc,
    program,
    stdout,
    stderr: sink.err.join(''),
    /** What was written with outRaw, byte for byte. */
    raw: Buffer.concat(raw),
    exitCode,
    json: () => JSON.parse(stdout) as Record<string, unknown>,
  };
}

const msg = (rc: FakeRc, label: string) => {
  const m = rc.expected.messages.find((x) => x.label === label);
  if (!m) throw new Error(label);
  return m;
};

const fixture = new FakeRc(DIR, 'alice');
const GROUP = fixture.expected.rooms.group;
const DM = fixture.expected.rooms.dm;

/** The same call through the MCP server, for parity checks. */
async function mcpCall(name: string, args: Record<string, unknown>) {
  const rc = new FakeRc(DIR, 'alice');
  const app = new App({ config: configFor(rc, {}), client: rc });
  const server = createServer(app);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);
  try {
    const res = await client.callTool({ name, arguments: args });
    const content = res.content as Array<{ type: string; text?: string }>;
    return JSON.parse(content[0]?.text ?? '{}') as Record<string, unknown>;
  } finally {
    await client.close();
    app.close();
  }
}

/** Drops values that depend on the wall clock (sync times). */
function stable(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value), (key, v) => (key === 'last_synced' ? undefined : v));
}

describe('CLI: command surface', () => {
  it('has a command for every MCP tool, plus serve and the maintenance commands', async () => {
    const { program } = await cli([]).catch(() => ({ program: undefined }));
    const names = (program as Command | undefined)?.commands.map((c) => c.name()) ?? [];
    expect(names.sort()).toEqual(
      [
        'doctor',
        'export',
        'file',
        'message',
        'messages',
        'purge',
        'rooms',
        'search',
        'serve',
        'sync',
        'thread',
        'user',
        'watch',
      ].sort(),
    );
  });

  it('--help describes the flow and every tool command', async () => {
    const { stdout, exitCode } = await cli(['--help']);
    expect(exitCode).toBe(0);
    for (const c of ['rooms', 'messages', 'thread', 'message', 'search', 'sync', 'file', 'user']) {
      expect(stdout).toMatch(new RegExp(`\\n\\s+${c}\\b`));
    }
    expect(stdout).toContain('--json');
  });

  it.each([
    ['messages', 'x', '-n', '0', 'expected an integer from 1 to 200'],
    ['messages', 'x', '-n', '201', 'expected an integer from 1 to 200'],
    ['rooms', '-n', '1.5', 'expected an integer from 1 to 500'],
    ['thread', 'x', '-n', 'abc', 'expected an integer from 1 to 1000'],
    ['search', 'x', '-n', '101', 'expected an integer from 1 to 100'],
    ['sync', '--max-messages', '-3', 'expected a positive integer'],
    ['file', 'x', '--max-inline-bytes', '1e3', 'expected a non-negative integer'],
  ])('rejects invalid numbers: %s %s %s %s', async (...argv) => {
    const expected = argv.pop() as string;
    const { exitCode, stderr } = await cli(argv);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(expected);
  });

  it('rejects an unknown room type', async () => {
    const { exitCode, stderr } = await cli(['rooms', '--type', 'team']);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Allowed choices are all, channel, private-group, direct-message');
  });
});

describe('CLI: --json is the MCP tool payload', () => {
  it.each([
    ['list_rooms', {}, ['rooms']],
    ['list_rooms', { type: 'direct-message' }, ['rooms', '--type', 'direct-message']],
    ['get_messages', { room: GROUP.name, limit: 5 }, ['messages', GROUP.name, '-n', '5']],
    ['get_messages', { room: GROUP.rid, include_thread_replies: true }, ['messages', GROUP.rid, '--threads']],
    ['get_thread', { thread_id: msg(fixture, 'M1-plain').msgId }, ['thread', msg(fixture, 'M1-plain').msgId]],
    ['get_message', { id: msg(fixture, 'M6-quote').msgId }, ['message', msg(fixture, 'M6-quote').msgId]],
    ['search', { query: 'deploy runbook' }, ['search', 'deploy', 'runbook']],
    [
      'search',
      { query: 'version', thread_id: msg(fixture, 'M1-plain').msgId },
      ['search', 'version', '-t', msg(fixture, 'M1-plain').msgId],
    ],
    ['get_user', { username: 'bob' }, ['user', '@bob']],
    ['sync', { max_messages: 2000 }, ['sync', '--max-messages', '2000']],
  ] as const)('%s %j', async (tool, args, argv) => {
    const [mcp, run] = await Promise.all([mcpCall(tool, args), cli([...argv, '--json'])]);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(stable(run.json())).toEqual(stable(mcp));
  });
});

describe('CLI: --json of file is the get_file metadata plus the text', () => {
  it('get_file', async () => {
    const id = msg(fixture, 'M7-file-text').msgId;
    const rc = new FakeRc(DIR, 'alice');
    const app = new App({ config: configFor(rc, {}), client: rc });
    const server = createServer(app);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientTransport);
    const res = await client.callTool({ name: 'get_file', arguments: { message_id: id } });
    const content = res.content as Array<{ text?: string }>;
    await client.close();
    app.close();
    const run = await cli(['file', '-m', id, '--json']);
    expect(run.json()).toEqual({ ...JSON.parse(content[0]?.text ?? '{}'), text: content[1]?.text });
  });
});

describe('CLI: text output', () => {
  it('rooms: one line per room with type, key status, id and index coverage; filters', async () => {
    const { stdout, exitCode } = await cli(['rooms']);
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/^E2EE: unlocked$/m);
    const line = stdout.split('\n').find((l) => l.startsWith(GROUP.name));
    expect(line).toContain('private-group');
    expect(line).toContain('encrypted key=ok');
    expect(line).toContain(`id=${GROUP.rid}`);
    const dms = await cli(['rooms', '-t', 'direct-message']);
    expect(dms.stdout).toContain(`id=${DM.rid}`);
    expect(dms.stdout).not.toContain(`id=${GROUP.rid}`);
    const filtered = await cli(['rooms', GROUP.name.slice(0, 6).toUpperCase(), '-e']);
    expect(filtered.stdout).toContain('1 room(s)');
  });

  it('messages: ids, decrypted text, thread facts; thread replies only with --threads', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const m1 = msg(rc, 'M1-plain');
    const reply = msg(rc, 'M4-thread-reply');
    const { stdout, exitCode } = await cli(['messages', GROUP.name, '-n', '50'], { rc });
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`# ${GROUP.name} (private-group, encrypted, key ok) id=${GROUP.rid}`);
    expect(stdout).toMatch(new RegExp(`Alice Anders \\(@alice\\) · id=${m1.msgId} · 2 replies`));
    expect(stdout).toContain(`  ${m1.text}`);
    expect(stdout).not.toContain(reply.text);
    const withThreads = await cli(['messages', GROUP.name, '-n', '50', '--threads']);
    expect(withThreads.stdout).toContain(`id=${reply.msgId} · in-thread=${m1.msgId}`);
  });

  it('messages: the printed `older:` command pages back through the whole room without gaps or repeats', async () => {
    const dataDir = tmp();
    const rc = new FakeRc(DIR, 'alice');
    const all = await cli(['messages', GROUP.rid, '-n', '200', '--json'], { rc, dataDir });
    const expectedIds = (all.json().messages as Array<{ id: string }>).map((m) => m.id);
    expect(expectedIds.length).toBeGreaterThan(5);

    const seen: string[] = [];
    let argv = ['messages', GROUP.rid, '-n', '3'];
    for (let page = 0; page < 50; page++) {
      const { stdout, exitCode } = await cli(argv, { rc, dataDir });
      expect(exitCode).toBe(0);
      const ids = [...stdout.matchAll(/ · id=([A-Za-z0-9._-]+)/g)].map((m) => m[1] as string);
      seen.unshift(...ids);
      const older = stdout.match(/^older: rc-mcp (.+)$/m)?.[1];
      if (!older) break;
      argv = older.split(' ');
      expect(argv).toEqual(['messages', GROUP.rid, '--before', expect.any(String), '-n', '3']);
    }
    expect(seen).toEqual(expectedIds);
  });

  it('thread: by id, by any reply id and by URL, root first then replies in order', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const m1 = msg(rc, 'M1-plain');
    const replies = [msg(rc, 'M4-thread-reply'), msg(rc, 'P3-thread-post-reset')];
    const byUrl = await cli(['thread', `http://localhost:3000/group/${GROUP.name}/thread/${m1.msgId}`]);
    const byReply = await cli(['thread', replies[0]?.msgId ?? '']);
    for (const { stdout, exitCode } of [byUrl, byReply]) {
      expect(exitCode).toBe(0);
      expect(stdout).toContain(`# Thread ${m1.msgId} in ${GROUP.name}`);
      expect(stdout).toContain('2 replies; times in UTC');
      const order = [m1.text, ...replies.map((r) => r.text)].map((t) => stdout.indexOf(t));
      expect(order.every((i) => i >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(stdout).not.toContain('in-thread=');
    }
    const limited = await cli(['thread', m1.msgId, '-n', '1']);
    expect(limited.stdout).toContain('showing the first 1');
    expect(limited.stdout).toMatch(new RegExp(`^more: rc-mcp thread ${m1.msgId} -n 2$`, 'm'));
    // The printed command is runnable as is and returns every reply.
    const more = limited.stdout.match(/^more: rc-mcp (.+)$/m)?.[1]?.split(' ') ?? [];
    const all = await cli(more);
    expect(all.stdout).toContain('2 replies; times in UTC');
    expect(all.stdout).not.toContain('more:');
  });

  it('message: by permalink, with the quoted message resolved (or not, with --no-quotes)', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const quote = msg(rc, 'M6-quote');
    const m1 = msg(rc, 'M1-plain');
    const { stdout, exitCode } = await cli(['message', `http://localhost:3000/group/x?msg=${quote.msgId}`]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Agreed, this is the canonical runbook. Pin it?');
    expect(stdout).toContain(`↪ quotes id=${m1.msgId}`);
    expect(stdout).toContain('quoted message:');
    expect(stdout).toContain(m1.text);
    expect(stdout).toContain(`?msg=${quote.msgId}`);
    const noQuotes = await cli(['message', quote.msgId, '--no-quotes']);
    expect(noQuotes.stdout).not.toContain('quoted message:');
    const root = await cli(['message', m1.msgId]);
    expect(root.stdout).toContain(
      `note: This message starts a thread with 2 replies; read it with \`rc-mcp thread <id>\`.`,
    );
  });

  it('search: highlighted snippets with room, author and id; author, thread and date filters', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const m2 = msg(rc, 'M2-long');
    const { stdout, exitCode } = await cli(['search', 'electionTimeoutMillis']);
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`${GROUP.name} · Bob Brown (@bob) · id=${m2.msgId}`);
    expect(stdout).toContain('«electionTimeoutMillis»');
    expect(stdout).toMatch(/^1 result\(s\); index: \d+ messages in 2 rooms; times in UTC$/m);
    expect((await cli(['search', 'runbook', '-f', 'carol'])).stdout).toMatch(/^0 result\(s\)/m);
    expect((await cli(['search', 'runbook', '--after', '2100-01-01'])).stdout).toMatch(/^0 result\(s\)/m);
    const inThread = await cli(['search', 'version', '-t', msg(rc, 'M1-plain').msgId, '--json']);
    expect((inThread.json().results as unknown[]).length).toBeGreaterThanOrEqual(2);
  });

  it('search: --server / --no-server set include_server_search, neither leaves the default', async () => {
    const opt = async (...flags: string[]) => {
      const { program } = await cli(['search', 'x', '--no-refresh', ...flags]);
      return program.commands.find((c) => c.name() === 'search')?.opts().server;
    };
    expect(await opt()).toBeUndefined();
    expect(await opt('--server')).toBe(true);
    expect(await opt('--no-server')).toBe(false);
  });

  it('user: by username (with @) and by id', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const byName = await cli(['user', '@bob']);
    expect(byName.stdout).toMatch(/^@bob \(bob\) id=\S+\n {2}status: online/m);
    const id = rc.expected.users.bob.userId;
    expect((await cli(['user', id, '--id'])).stdout).toContain(`id=${id}`);
  });

  it('sync: per-room summary; a second run finds nothing new', async () => {
    const dataDir = tmp();
    const rc = new FakeRc(DIR, 'alice');
    const first = await cli(['sync'], { rc, dataDir });
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toMatch(/^checked 2 rooms: \+\d+ new/m);
    expect((await cli(['sync'], { rc, dataDir })).stdout).toMatch(/^checked \d+ rooms: \+0 new/m);
  });

  it('without the E2EE password, messages say why they cannot be read instead of showing text', async () => {
    const { stdout, exitCode } = await cli(['messages', GROUP.rid], { password: null });
    expect(exitCode).toBe(0);
    expect(stdout).toContain('[undecryptable: no-room-key]');
    const rooms = await cli(['rooms'], { password: null });
    expect(rooms.stdout).toMatch(/^E2EE: unavailable: no-e2ee-password — Set RC_E2EE_PASSWORD/m);
  });
});

describe('CLI: files', () => {
  it('prints a text attachment as-is on stdout, its description on stderr', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const { stdout, stderr, exitCode, raw } = await cli(['file', '-m', msg(rc, 'M7-file-text').msgId]);
    expect(exitCode, stderr).toBe(0);
    // Byte for byte: no added newline, no re-encoding (the redirected file matches the uploader's SHA-256).
    expect(raw.equals(readFileSync(join(DIR, 'plain', 'release-checklist.md')))).toBe(true);
    expect(stdout).toBe(raw.toString('utf8'));
    expect(stderr).toMatch(/^release-checklist\.md file_id=\S+ \(text\/markdown, .*encrypted, integrity verified/);
  });

  it('by file_id too; --json carries the metadata and the text', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    await cli(['sync'], { rc, dataDir }); // file ids are looked up in the index
    const listed = await cli(['messages', GROUP.rid, '-n', '200', '--json'], { rc, dataDir });
    const m7 = (listed.json().messages as Array<{ id: string; attachments?: Array<{ file_id?: string }> }>).find(
      (m) => m.id === msg(rc, 'M7-file-text').msgId,
    );
    const fileId = m7?.attachments?.find((a) => a.file_id)?.file_id ?? '';
    const res = await cli(['file', fileId, '--json'], { rc, dataDir });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.json()).toMatchObject({
      file_id: fileId,
      name: 'release-checklist.md',
      integrity: 'verified',
      inline: true,
      text: readFileSync(join(DIR, 'plain', 'release-checklist.md'), 'utf8'),
    });
  });

  it('saves a binary file to the private files directory (0600, marked for purge) and prints the path', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    const { stdout, exitCode, stderr } = await cli(['file', '-m', msg(rc, 'M8-file-image').msgId], { rc, dataDir });
    expect(exitCode, stderr).toBe(0);
    const path = stdout.match(/→ (.+)$/m)?.[1] ?? '';
    expect(path.startsWith(join(dataDir, 'files'))).toBe(true);
    expect(readFileSync(path).equals(readFileSync(join(DIR, 'plain', 'diagram.png')))).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dataDir, 'files', '.rc-mcp-files'))).toBe(true);
    expect(stdout).toMatch(/^saved diagram\.png file_id=\S+ \(image\/png, .*integrity verified/m);
  });

  it('-o to a device such as /dev/null works and leaves its mode alone', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const mode = statSync('/dev/null').mode;
    const { exitCode, stderr } = await cli(['file', '-m', msg(rc, 'M8-file-image').msgId, '-o', '/dev/null']);
    expect(exitCode, stderr).toBe(0);
    expect(existsSync('/dev/null')).toBe(true);
    expect(statSync('/dev/null').mode).toBe(mode);
  });

  it('-o writes the decrypted file with mode 0600, also over an existing file', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const target = join(tmp(), 'out.png');
    writeFileSync(target, 'old', { mode: 0o644 });
    const { exitCode, stdout } = await cli(['file', '-m', msg(rc, 'M8-file-image').msgId, '-o', target]);
    expect(exitCode).toBe(0);
    expect(readFileSync(target).equals(readFileSync(join(DIR, 'plain', 'diagram.png')))).toBe(true);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(stdout).toContain(`→ ${target}`);
  });

  it('in ephemeral mode a binary file needs -o (nothing is written by default)', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const { exitCode, stderr, stdout } = await cli(['file', '-m', msg(rc, 'M8-file-image').msgId]);
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('[output-required]');
    expect(stderr).toContain('Pass -o <path>');
  });

  it('in ephemeral mode without -o, a download larger than --max-inline-bytes stops early', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const { exitCode, stderr } = await cli(['file', '-m', msg(rc, 'M7-file-text').msgId, '--max-inline-bytes', '10'], {
      rc,
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('larger than 10 bytes');
    expect(stderr).toContain('[output-required]');
    expect(rc.downloadLimits).toEqual([10]);
  });

  it('--max-inline-bytes 0 saves even a text file instead of printing it', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    const { stdout } = await cli(['file', '-m', msg(rc, 'M7-file-text').msgId, '--max-inline-bytes', '0'], {
      rc,
      dataDir,
    });
    expect(stdout).toMatch(/^saved release-checklist\.md/m);
  });
});

describe('CLI: errors', () => {
  it('serve --channel must name its senders (or allow anyone explicitly); --channel-* need --channel', async () => {
    const ungated = await cli(['serve', '--channel']);
    expect(ungated.exitCode).toBe(1);
    expect(ungated.stderr).toContain('--channel needs --channel-from');
    const orphan = await cli(['serve', '--channel-from', 'bob']);
    expect(orphan.exitCode).toBe(1);
    expect(orphan.stderr).toContain('--channel-* options need --channel');
    expect(orphan.stderr).not.toContain('internal');
  });

  it('report the message, the error code and a hint phrased for the CLI; exit code 1', async () => {
    const { exitCode, stderr, stdout } = await cli(['messages', 'no-such-room']);
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('No room matching "no-such-room"');
    expect(stderr).toContain('[room-not-found]');
    expect(stderr).toContain('→ Run `rc-mcp rooms` to see room ids and names.');
  });

  it('invalid dates and missing references are invalid-argument', async () => {
    expect((await cli(['messages', GROUP.rid, '--before', 'yesterday'])).stderr).toContain('[invalid-argument]');
    expect((await cli(['message', 'not a valid id'])).stderr).toContain('[invalid-argument]');
    // Messages that name tool arguments are phrased for the CLI.
    expect((await cli(['file'])).stderr).toContain('Provide a file_id or --message <id>. [invalid-argument]');
  });

  it('network failures map to rocketchat-* codes with the doctor hint', async () => {
    const rc = new FakeRc(DIR, 'alice');
    rc.down = true;
    const { exitCode, stderr } = await cli(['rooms'], { rc });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('[rocketchat-network]');
    expect(stderr).toContain('rc-mcp doctor');
  });

  it('with an index, read commands keep answering while Rocket.Chat is down, and say so', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    await cli(['sync'], { rc, dataDir });
    rc.down = true;
    // Six minutes later the index is stale, so the commands need the network.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 });
    try {
      const search = await cli(['search', 'runbook'], { rc, dataDir });
      expect(search.exitCode, search.stderr).toBe(0);
      expect(search.stdout).toMatch(/^[1-9]\d* result\(s\)/m);
      expect(search.stdout).toMatch(/^note: could not .*results come from the local index and may be stale$/m);
      const page = await cli(['messages', GROUP.rid, '-n', '3'], { rc, dataDir });
      expect(page.exitCode, page.stderr).toBe(0);
      expect(page.stdout).toContain('3 message(s)');
      expect(page.stdout).toMatch(/^note: .*local index/m);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('CLI: consecutive commands share staleness through the index', () => {
  it('a second command within a minute does not refresh the room list or re-sync again', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    await cli(['search', 'runbook'], { rc, dataDir });
    const before = rc.calls.length;
    await cli(['search', 'deploy'], { rc, dataDir });
    await cli(['rooms', '--json'], { rc, dataDir });
    const later = rc.calls.slice(before).map((c) => c.endpoint);
    expect(later).not.toContain('subscriptions.get');
    expect(later).not.toContain('rooms.get');
    expect(later).not.toContain('rooms.history');
  });

  it('a long-running process keeps refreshing on its own schedule, whatever other processes record', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    const server = new App({ config: configFor(rc, { dataDir }), client: rc });
    try {
      await server.refreshRooms(0); // like serve's warm-up
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
      // A CLI command refreshes the room list a minute later; the server's own cache is still a minute old.
      await cli(['rooms'], { rc, dataDir });
      const before = rc.calls.length;
      await server.refreshRooms(60_000);
      expect(rc.calls.slice(before).map((c) => c.endpoint)).toContain('subscriptions.get');
      // Right after its own refresh it does not refresh again.
      const after = rc.calls.length;
      await server.refreshRooms(60_000);
      expect(rc.calls.length).toBe(after);
    } finally {
      vi.useRealTimers();
      server.close();
    }
  });

  it('a process whose own first refresh failed still refreshes once the shared time is a minute old', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    await cli(['rooms'], { rc, dataDir }); // the index has rooms and a fresh shared refresh time
    const server = new App({ config: configFor(rc, { dataDir }), client: rc }); // its warm-up never ran
    try {
      await server.refreshRooms(60_000); // skipped: the shared time is fresh
      for (let minute = 1; minute <= 3; minute++) {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
        await cli(['rooms', 'x'], { rc, dataDir }); // another process keeps the shared time fresh
        const before = rc.calls.length;
        await server.refreshRooms(60_000);
        expect(
          rc.calls.slice(before).map((c) => c.endpoint),
          `minute ${minute}`,
        ).toContain('subscriptions.get');
      }
    } finally {
      vi.useRealTimers();
      server.close();
    }
  });

  it('a timestamp in the future (clock skew) is ignored', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    const a = new App({ config: configFor(rc, { dataDir }), client: rc });
    a.lastGlobalSyncAt = Date.now() + 3_600_000;
    expect(a.lastGlobalSyncAt).toBe(0);
    a.close();
  });

  it('the timestamps live in the index, so they survive a new App on the same data dir', () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    const a = new App({ config: configFor(rc, { dataDir }), client: rc });
    a.lastGlobalSyncAt = 1234;
    a.close();
    const b = new App({ config: configFor(rc, { dataDir }), client: rc });
    expect(b.lastGlobalSyncAt).toBe(1234);
    b.close();
  });
});

describe('CLI: maintenance commands', () => {
  it('export -o writes Markdown with mode 0600', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const target = join(tmp(), 'room.md');
    const { exitCode, stderr } = await cli(['export', GROUP.name, '-o', target], { rc });
    expect(exitCode, stderr).toBe(0);
    expect(readFileSync(target, 'utf8')).toContain(msg(rc, 'M1-plain').text);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(stderr).toMatch(/^wrote \d+ messages to /);
  });

  it('purge needs --yes without a terminal, then deletes the index and marked files directory', async () => {
    const rc = new FakeRc(DIR, 'alice');
    const dataDir = tmp();
    await cli(['file', '-m', msg(rc, 'M8-file-image').msgId], { rc, dataDir });
    const refused = await cli(['purge'], { rc, dataDir });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('refusing to purge without --yes');
    const done = await cli(['purge', '--yes'], { rc, dataDir });
    expect(done.stdout).toMatch(/^purged \d+ item\(s\)/);
    expect(existsSync(join(dataDir, 'files'))).toBe(false);
    expect(existsSync(join(dataDir, 'index.sqlite'))).toBe(false);
  });
});

describe('CLI: stdout closed early', () => {
  it('a reader that stops (`| head`) ends the command quietly with exit 0, not an EPIPE crash', async () => {
    const script = [
      "process.on('uncaughtException', (e) => { process.stderr.write('UNCAUGHT ' + e.code); process.exit(1); });",
      `const m = await import(${JSON.stringify(join(REPO_ROOT, 'src', 'cli', 'output.ts'))});`,
      "for (let i = 0; i < 20000; i++) m.out('x'.repeat(100));",
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.stdout.once('data', () => child.stdout.destroy());
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(stderr).toBe('');
    expect(code).toBe(0);
  });
});

describe('CLI: unknown commands', () => {
  it.each([
    ['room', "unknown command 'room' (did you mean 'rooms'?)"],
    ['serch', "unknown command 'serch' (did you mean 'search'?)"],
    ['threads', "unknown command 'threads' (did you mean 'thread'?)"],
    ['frobnicate', "unknown command 'frobnicate'\nCommands: rooms,"],
  ])('%s', async (word, expected) => {
    const { exitCode, stderr, stdout } = await cli([word, 'x']);
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(expected);
  });

  it('also with options after the mistyped command, and for unknown options', async () => {
    const typo = await cli(['serch', 'deploy', '-n', '5', '--json']);
    expect(typo.exitCode).toBe(1);
    expect(typo.stderr).toContain("unknown command 'serch' (did you mean 'search'?)");
    const opt = await cli(['--bogus']);
    expect(opt.exitCode).toBe(1);
    expect(opt.stderr).toContain("unknown option '--bogus'");
  });

  it('closest only suggests likely typos', () => {
    expect(closest('mesages', ['messages', 'message'])).toBe('messages');
    expect(closest('USER', ['user'])).toBe('user');
    expect(closest('zzz', ['rooms', 'user'])).toBeUndefined();
  });
});

describe('CLI: rendering helpers', () => {
  it('forCli leaves no MCP tool names or tool arguments in any hint or note of the operations', () => {
    // Hints and notes come from the operations and the failure reasons; server.ts holds MCP-only descriptions.
    const sources = ['src/mcp/operations.ts', 'src/mcp/format.ts'].map((f) => readFileSync(join(REPO_ROOT, f), 'utf8'));
    const literals = sources.flatMap((src) =>
      [...src.matchAll(/(['`])((?:(?!\1)[^\\\n]|\\.)*?)\1/g)].map((m) => m[2] as string),
    );
    const mcpish =
      /\b(list_rooms|get_messages|get_thread|get_message|get_file|get_user|older_than_cursor|message_id that)\b|\bcall sync\b|\brun sync\b/;
    const userFacing = literals.filter((l) => mcpish.test(l) && /[A-Z].* /.test(l));
    expect(userFacing.length).toBeGreaterThan(3);
    for (const l of userFacing) expect(forCli(l), l).not.toMatch(mcpish);
  });

  it('shellArg quotes only when needed', () => {
    expect(shellArg('6ad1459708d9d91a69c55ade')).toBe('6ad1459708d9d91a69c55ade');
    expect(shellArg('2026-03-01T14:00:00.000Z')).toBe('2026-03-01T14:00:00.000Z');
    expect(shellArg("dev team's room")).toBe(`'dev team'\\''s room'`);
  });

  it('renderMessage shows attachments, quotes and undecryptable reasons compactly', () => {
    const text = renderMessage({
      id: 'a1',
      room_id: 'r1',
      ts: '2026-03-01T14:05:09.000Z',
      author: '@alice',
      text: '',
      encrypted: true,
      undecryptable: { reason: 'room-key-missing', hint: 'No key.' },
      attachments: [{ file_id: 'f1', name: 'x.pdf', type: 'application/pdf', size: 2048, encrypted: true }],
      permalink: 'http://x/?msg=a1',
    });
    expect(text).toBe(
      [
        '[2026-03-01 14:05] @alice · id=a1',
        '  [undecryptable: room-key-missing] No key.',
        '  📎 x.pdf (application/pdf, 2.0 KiB, encrypted) file_id=f1',
      ].join('\n'),
    );
  });
});
