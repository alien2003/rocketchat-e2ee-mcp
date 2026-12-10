#!/usr/bin/env node
/**
 * rc-mcp — read-only, E2EE-aware Rocket.Chat MCP server and CLI. The commands are defined in `program.ts`:
 *
 *   rc-mcp [serve]                  MCP server over stdio (default)
 *   rc-mcp rooms|messages|thread|message|search|sync|file|user
 *                                   the MCP tools as commands (text output, or --json for the tool payload)
 *   rc-mcp watch                    new messages as they arrive, one line each (scripts, Claude Code Monitor)
 *   rc-mcp doctor                   connectivity, token, E2EE key state, unreadable rooms
 *   rc-mcp export <room>            room or thread to Markdown
 *   rc-mcp purge                    delete the local index
 */
import { App } from '../app.ts';
import { loadConfig } from '../config.ts';
import { log, setLogLevel } from '../logger.ts';
import { toErrorPayload } from '../mcp/server.ts';
import { buildProgram } from './program.ts';

// Everything rc-mcp writes (index, cached files) is private to the user, including SQLite's WAL/SHM files.
process.umask(0o077);

process.on('uncaughtException', (error) => {
  log.error('uncaught exception', { error: toErrorPayload(error) });
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  log.error('unhandled rejection', { error: toErrorPayload(error) });
  process.exit(1);
});

const program = buildProgram({
  makeApp(options = {}) {
    const config = loadConfig();
    setLogLevel(config.logLevel);
    return new App({ config, ...(options.interactive ? { interactive: true } : {}) });
  },
  loadConfig,
  // Loaded lazily, and never by `serve`: there stdout is the MCP JSON-RPC channel.
  output: () => import('./output.ts'),
  stderr: (text) => process.stderr.write(text),
  exit: (code) => process.exit(code),
  setExitCode: (code) => {
    process.exitCode = code;
  },
  serve: async (app, options) => (await import('../mcp/stdio.ts')).serveStdio(app, options),
  stdinIsTTY: Boolean(process.stdin.isTTY),
});

program.parseAsync(process.argv).catch((error: unknown) => {
  const e = toErrorPayload(error);
  process.stderr.write(`rc-mcp: ${e.message} [${e.code}]\n`);
  process.exit(1);
});
