#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevGenLiteMcpServer, MCP_SERVER_VERSION } from './server.js';
import { formatHelp, parseCliArgs, runDoctor } from './cli.js';

export async function runServer(): Promise<void> {
  const mcp = new DevGenLiteMcpServer();
  await mcp.start();
}

function resolveCanonicalPath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

// Guard: Only start the Stdio server when this file is executed directly as the CLI entrypoint
// (including through npx / node_modules/.bin symlinks). Prevents hanging when imported by other scripts.
const isDirectExecution =
  Boolean(process.argv[1]) &&
  resolveCanonicalPath(process.argv[1]).toLowerCase() ===
    resolveCanonicalPath(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectExecution) {
  const cmd = parseCliArgs(process.argv.slice(2));
  if (cmd.kind === 'help') {
    process.stdout.write(formatHelp());
  } else if (cmd.kind === 'version') {
    process.stdout.write(`${MCP_SERVER_VERSION}\n`);
  } else if (cmd.kind === 'doctor') {
    runDoctor({ printConfig: cmd.printConfig })
      .then((result) => {
        process.stdout.write(result.output);
        process.exitCode = result.ok ? 0 : 1;
      })
      .catch((err) => {
        console.error('Doctor error:', err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      });
  } else if (cmd.kind === 'error') {
    process.stderr.write(`Error: ${cmd.message}\n\n${formatHelp()}`);
    process.exitCode = 1;
  } else {
    runServer().catch((err) => {
      console.error('Fatal MCP Server error:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  }
}
