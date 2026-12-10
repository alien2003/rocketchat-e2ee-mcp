/**
 * The ONLY module allowed to write to stdout, and only for non-`serve` commands (doctor, search, export, ...).
 * `rc-mcp serve` never imports this: its stdout is the MCP JSON-RPC channel (enforced by test/unit/stdout-guard).
 */

// A reader that stops early (`rc-mcp messages … | head`) closes the pipe. That is not an error: end quietly
// instead of crashing with EPIPE and an error log.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
  throw error;
});

export function out(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

export function outJson(data: unknown): void {
  out(JSON.stringify(data, null, 2));
}

/** Writes bytes unchanged (no added newline, no re-encoding), e.g. a decrypted file. */
export function outRaw(data: Uint8Array): void {
  process.stdout.write(data);
}
