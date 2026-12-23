// Test tooling only: never imported by a production module. Fixed argv, no shell, no secret args.
// nosemgrep: ts-no-child-process -- cross-language integration harness, analogous to go-agent.ts
import { execFile, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { onTestFinished } from 'vitest';

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Builds the real CLI, so the test exercises what users run. */
export async function buildCli(output: string): Promise<void> {
  await promisify(execFile)('go', ['build', '-o', output, './cli/cmd/shipkeep'], {
    cwd: resolve(__dirname, '../../../..'),
  });
}

/** Secrets go through standard input, as the CLI requires: never as an argument. */
export function runCli(
  binary: string,
  args: readonly string[],
  environment: Readonly<Record<string, string>>,
  cwd: string,
  input = '',
): Promise<CliResult> {
  return new Promise((accept, reject) => {
    const child = spawn(binary, [...args], {
      cwd,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data: Buffer) => (stdout += data.toString()));
    child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
    child.once('error', reject);
    child.once('close', (code) => {
      accept({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

export interface Assistant {
  /** The names of the tools offered. */
  readonly tools: readonly string[];
  /** The texts that a tool answers, and whether it says that it failed. */
  call(name: string, args?: Record<string, unknown>): Promise<{ texts: string[]; failed: boolean }>;
  close(): Promise<CliResult>;
}

interface McpMessage {
  id?: number;
  result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean };
  error?: { message: string };
}

/** Speaks to `shipkeep mcp` as the program of an assistant does: one JSON message a line. */
export async function startAssistant(
  binary: string,
  args: readonly string[],
  environment: Readonly<Record<string, string>>,
  cwd: string,
): Promise<Assistant> {
  const child = spawn(binary, ['mcp', ...args], {
    cwd,
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // A test that fails before `close` leaves nothing running.
  onTestFinished(() => {
    child.kill();
  });
  let stdout = '';
  let stderr = '';
  let line = '';
  let sent = 0;
  const waiting = new Map<number, (message: McpMessage) => void>();
  const ended = new Promise<CliResult>((accept, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      accept({ code, stdout, stderr });
      for (const answer of waiting.values())
        answer({ error: { message: `it ended with ${String(code)}: ${stderr}` } });
    });
  });
  // Decoded by the stream: a character can be cut between two chunks.
  child.stderr.setEncoding('utf8').on('data', (data: string) => (stderr += data));
  child.stdout.setEncoding('utf8').on('data', (data: string) => {
    stdout += data;
    const lines = (line + data).split('\n');
    line = lines.pop() ?? '';
    for (const one of lines) {
      const message = JSON.parse(one) as McpMessage;
      if (message.id === undefined) continue;
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const send = (message: object): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const ask = async (method: string, params: object) => {
    const id = ++sent;
    const { result, error } = await new Promise<McpMessage>((accept) => {
      waiting.set(id, accept);
      send({ id, method, params });
    });
    if (!result) throw new Error(`${method}: ${error?.message ?? 'no answer'}`);
    return result;
  };
  await ask('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  send({ method: 'notifications/initialized' });
  const listed = await ask('tools/list', {});
  return {
    tools: (listed.tools ?? []).map((tool) => tool.name),
    call: async (name, given = {}) => {
      const answered = await ask('tools/call', { name, arguments: given });
      return {
        texts: (answered.content ?? []).map((part) => part.text),
        failed: answered.isError === true,
      };
    },
    close: () => {
      child.stdin.end();
      return ended;
    },
  };
}
