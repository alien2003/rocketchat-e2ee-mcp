/**
 * Claude Code channel (research preview): with `rc-mcp serve --channel`, the server declares the
 * `claude/channel` capability and pushes every new matching message into the running Claude Code session as a
 * `notifications/claude/channel` event, so the agent can react without polling. One-way: nothing is ever sent to
 * Rocket.Chat. See https://code.claude.com/docs/en/channels-reference and ADR 0005.
 */

import type { App } from '../app.ts';
import { createLogger } from '../logger.ts';
import { RcApiError } from '../rc-api/errors.ts';
import { ToolError } from './operations.ts';
import type { DeliveredMessage, WaitArgs } from './watch.ts';
import { isTransient, MessageWaiter, sleep } from './watch.ts';

const log = createLogger({ name: 'channel' });

export const CHANNEL_METHOD = 'notifications/claude/channel';
const RETRY_MS = 30_000;
/** Longest text pushed in one event; longer messages are cut (the agent can read the rest with get_message). */
const MAX_CONTENT_CHARS = 8000;

export interface ChannelOptions {
  filter: Omit<WaitArgs, 'cursor' | 'since'>;
  intervalMs: number;
}

export interface ChannelEvent {
  content: string;
  meta: Record<string, string>;
}

/** Event for one message: `meta` keys use only [A-Za-z0-9_] (Claude Code drops other keys). */
export function toChannelEvent(m: DeliveredMessage): ChannelEvent {
  let content = m.undecryptable
    ? `[message could not be decrypted: ${String((m.undecryptable as { reason?: unknown }).reason ?? 'unknown')}]`
    : m.text;
  for (const a of m.attachments ?? []) {
    const name = typeof a.name === 'string' ? a.name : 'attachment';
    content += `\n[attachment: ${name}${typeof a.file_id === 'string' ? ` (file_id ${a.file_id})` : ''}]`;
  }
  if (content.length > MAX_CONTENT_CHARS) {
    content = `${content.slice(0, MAX_CONTENT_CHARS)}\n[truncated; read the full message with get_message id=${m.id}]`;
  }
  const meta: Record<string, string> = {
    room: m.room ?? m.room_id,
    room_id: m.room_id,
    author: m.author,
    message_id: m.id,
    ts: m.ts,
    permalink: m.permalink,
  };
  if (m.thread_id) meta.thread_id = m.thread_id;
  if (m.event === 'decrypted') meta.event = 'decrypted_later';
  if (m.encrypted) meta.encrypted = 'true';
  return { content, meta };
}

export type Notify = (event: ChannelEvent) => Promise<void>;

/** Errors that a retry will not fix: a bad room filter, a revoked token, missing permissions. */
function isPermanent(error: unknown): boolean {
  if (error instanceof ToolError) return true;
  return error instanceof RcApiError && !isTransient(error);
}

/**
 * Pushes matching messages until `signal` aborts. Survives Rocket.Chat outages: on a transient error it waits and
 * resumes from its cursor (committed after every pushed message), so nothing is lost or pushed twice. A permanent
 * error (bad room, revoked token) stops the channel after pushing one event that explains why.
 */
export async function runChannel(
  app: App,
  options: ChannelOptions,
  notify: Notify,
  signal: AbortSignal,
): Promise<void> {
  let cursor: string | undefined;
  while (!signal.aborted) {
    let waiter: MessageWaiter | undefined;
    try {
      waiter = await MessageWaiter.open(app, { ...options.filter, ...(cursor ? { cursor } : {}) }, signal);
      cursor = waiter.cursor;
      log.info('channel: watching for new messages', { rooms: waiter.rooms?.length ?? 'all' });
      while (!signal.aborted) {
        const res = await waiter.next({ timeoutMs: 10 * 60_000, intervalMs: options.intervalMs, signal });
        for (const item of res.items) {
          await notify(toChannelEvent(item.message));
          cursor = item.cursor;
        }
        if (!res.items.length && !res.aborted) cursor = waiter.cursor;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isPermanent(error)) {
        const code = error instanceof ToolError ? error.code : `rocketchat-${(error as RcApiError).code}`;
        log.error('channel: stopped', { code, error: message });
        await notify({
          content: `rc-mcp stopped pushing Rocket.Chat messages: ${message} (${code}). Fix the channel options or credentials and restart the MCP server.`,
          meta: { event: 'channel_error', code },
        }).catch(() => undefined);
        return;
      }
      log.warn('channel: watching failed; retrying', { error: message, retryInSeconds: RETRY_MS / 1000 });
      await sleep(RETRY_MS, signal);
    } finally {
      waiter?.close();
    }
  }
}
