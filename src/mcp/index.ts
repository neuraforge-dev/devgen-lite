#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevGenLiteMcpServer } from './server.js';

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
  runServer().catch((err) => {
    console.error('Fatal MCP Server error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
