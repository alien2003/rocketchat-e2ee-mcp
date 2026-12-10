/**
 * Integration: the real `rc-mcp` CLI process, one command at a time, against the compose stack. Verifies that the
 * tool commands decrypt real content (including after the room key reset and an encrypted file), that their
 * `--json` output matches the documented tool payload, and that consecutive commands share staleness through
 * the index instead of repeating REST calls.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../support/stack.ts';
import { credentials, stackOrSkip } from './helpers.ts';

const { stack, expected } = stackOrSkip();
const byLabel = (l: string) => {
  const m = expected.messages.find((x) => x.label === l);
  if (!m) throw new Error(l);
  return m;
};
const fixture = (rel: string) => join(stack.groundTruth?.fixtureDir ?? '', rel);

const BIN = process.env.RC_MCP_BIN ?? join(REPO_ROOT, 'src', 'cli', 'main.ts');
const dataDir = mkdtempSync(join(tmpdir(), 'rc-mcp-cli-it-'));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const alice = credentials(stack, 'alice');

async function rc(args: string[], env: Record<string, string> = {}) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [BIN, ...args], {
      env: {
        PATH: process.env.PATH ?? '',
        RC_URL: stack.url,
        RC_USER_ID: alice.userId,
        RC_AUTH_TOKEN: alice.authToken,
        RC_E2EE_PASSWORD: alice.e2eePassword ?? '',
        RC_MCP_DATA_DIR: dataDir,
        RC_MCP_EPHEMERAL: '0',
        // No user config file: an empty RC_MCP_CONFIG falls back to $XDG_CONFIG_HOME/rc-mcp/config.json.
        RC_MCP_CONFIG: '',
        XDG_CONFIG_HOME: dataDir,
        RC_MCP_LOG_LEVEL: 'warn',
        ...env,
      },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

describe('rc-mcp CLI (real process, real Rocket.Chat)', () => {
  it('sync indexes everything; rooms lists both encrypted rooms with their keys', async () => {
    const sync = await rc(['sync', '--json']);
    expect(sync.code, sync.stderr).toBe(0);
    expect((JSON.parse(sync.stdout) as { totals: { undecryptable: number } }).totals.undecryptable).toBe(0);
    const rooms = await rc(['rooms', '-e']);
    expect(rooms.code, rooms.stderr).toBe(0);
    expect(rooms.stdout).toMatch(/^E2EE: unlocked$/m);
    expect(rooms.stdout).toContain(`id=${expected.rooms.group.rid}`);
    expect(rooms.stdout).toContain(`id=${expected.rooms.dm.rid}`);
    expect(rooms.stdout).toContain('encrypted key=ok');
  });

  it('search finds a post-reset message of an encrypted room', async () => {
    const res = await rc(['search', 'freeze', 'deploys', 'Fridays']);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain(`id=${byLabel('P2-alice-post-reset').msgId}`);
    expect(res.stdout).toContain('«Fridays»');
  });

  it('thread prints the root and both replies (before and after the key reset)', async () => {
    const res = await rc(['thread', byLabel('M1-plain').msgId]);
    expect(res.code, res.stderr).toBe(0);
    for (const l of ['M1-plain', 'M4-thread-reply', 'P3-thread-post-reset'])
      expect(res.stdout).toContain(byLabel(l).text);
  });

  it('message by pasted URL shows the edited text', async () => {
    const m = byLabel('M5-edited');
    const res = await rc(['message', `${stack.url}/group/${expected.rooms.group.name}?msg=${m.msgId}`]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain(m.text);
    expect(res.stdout).toMatch(/ · edited/);
  });

  it('messages pages back with the printed `older:` command until the room is exhausted', async () => {
    const all = await rc(['messages', expected.rooms.group.rid, '-n', '200', '--json']);
    const ids = (JSON.parse(all.stdout) as { messages: Array<{ id: string }> }).messages.map((m) => m.id);
    const seen: string[] = [];
    let argv = ['messages', expected.rooms.group.rid, '-n', '4'];
    for (let i = 0; i < 40; i++) {
      const page = await rc(argv);
      expect(page.code, page.stderr).toBe(0);
      seen.unshift(...[...page.stdout.matchAll(/ · id=([A-Za-z0-9._-]+)/g)].map((x) => x[1] as string));
      const older = page.stdout.match(/^older: rc-mcp (.+)$/m)?.[1];
      if (!older) break;
      argv = older.split(' ');
    }
    expect(seen).toEqual(ids);
  });

  it('file prints a decrypted text upload byte for byte, and -o writes an encrypted image 0600', async () => {
    const m = byLabel('P4-file-post-reset');
    const text = await rc(['file', '-m', m.msgId]);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toBe(readFileSync(fixture(m.file?.contentFixture ?? ''), 'utf8'));
    expect(text.stderr).toContain('integrity verified');

    const img = byLabel('M8-file-image');
    const target = join(dataDir, 'diagram-out.png');
    const res = await rc(['file', '-m', img.msgId, '-o', target]);
    expect(res.code, res.stderr).toBe(0);
    expect(readFileSync(target).equals(readFileSync(fixture(img.file?.contentFixture ?? '')))).toBe(true);
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it('user looks up a member', async () => {
    const res = await rc(['user', '@bob', '--json']);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ username: 'bob' });
  });

  it('a command right after another does not refresh the room list again', async () => {
    await rc(['rooms']);
    const res = await rc(['rooms'], { RC_MCP_LOG_LEVEL: 'debug' });
    expect(res.code, res.stderr).toBe(0);
    const routes = [...res.stderr.matchAll(/"msg":"rest".*?"route":"([^"]+)"/g)].map((x) => x[1]);
    expect(routes).not.toContain('subscriptions.get');
    expect(routes).not.toContain('rooms.get');
  });

  it('errors: code and CLI hint on stderr, nothing on stdout, exit 1', async () => {
    const res = await rc(['messages', 'no-such-room']);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe('');
    expect(res.stderr).toContain('[room-not-found]');
    expect(res.stderr).toContain('rc-mcp rooms');
    expect(res.stderr).not.toContain(alice.authToken);
  });
});
