import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AdbBridge } from '../device/adb-bridge.js';
import { CLEAN_ROOM_SUPPORTED_SDK_LEVELS } from '../device/runtime-constants.js';
import type { DeviceInfo } from '../types/device.js';

const execFileAsync = promisify(execFile);

export type ConfigFormat = 'standard' | 'vscode' | 'kilo';

export type CliCommand =
  | { kind: 'serve' }
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'doctor'; printConfig?: ConfigFormat }
  | { kind: 'error'; message: string };

const VALID_CONFIG_FORMATS = new Set<ConfigFormat>(['standard', 'vscode', 'kilo']);

export function parseCliArgs(argv: readonly string[]): CliCommand {
  if (argv.length === 0) {
    return { kind: 'serve' };
  }

  const [first, ...rest] = argv;
  if (first === '--help' || first === '-h') {
    if (rest.length > 0) {
      return { kind: 'error', message: `Unexpected argument "${rest[0]}" after ${first}.` };
    }
    return { kind: 'help' };
  }

  if (first === '--version' || first === '-v') {
    if (rest.length > 0) {
      return { kind: 'error', message: `Unexpected argument "${rest[0]}" after ${first}.` };
    }
    return { kind: 'version' };
  }

  if (first === 'doctor') {
    if (rest.length === 0) {
      return { kind: 'doctor' };
    }
    const [flag, maybeFormat, ...extra] = rest;
    if (flag === '--print-config') {
      if (extra.length > 0) {
        return { kind: 'error', message: `Unexpected argument "${extra[0]}" after --print-config.` };
      }
      if (maybeFormat === undefined) {
        return { kind: 'doctor', printConfig: 'standard' };
      }
      if (VALID_CONFIG_FORMATS.has(maybeFormat as ConfigFormat)) {
        return { kind: 'doctor', printConfig: maybeFormat as ConfigFormat };
      }
      return {
        kind: 'error',
        message: `Invalid --print-config format "${maybeFormat}". Expected one of: standard, vscode, kilo.`,
      };
    }
    if (flag.startsWith('--print-config=')) {
      if (maybeFormat !== undefined) {
        return { kind: 'error', message: `Unexpected argument "${maybeFormat}" after ${flag}.` };
      }
      const value = flag.slice('--print-config='.length);
      if (VALID_CONFIG_FORMATS.has(value as ConfigFormat)) {
        return { kind: 'doctor', printConfig: value as ConfigFormat };
      }
      return {
        kind: 'error',
        message: `Invalid --print-config format "${value}". Expected one of: standard, vscode, kilo.`,
      };
    }
    return { kind: 'error', message: `Unknown option "${flag}" for doctor.` };
  }

  return { kind: 'error', message: `Unknown command or flag "${first}".` };
}

export function formatHelp(): string {
  return [
    'Usage: devgen-lite [command | flag]',
    '',
    'With no arguments, starts the stateless Android MCP server over stdio.',
    '',
    'Commands & Flags:',
    '  doctor                              Check Node, ADB, and connected Android device readiness (read-only)',
    '  doctor --print-config [format]      Run doctor and print an MCP config snippet (standard | vscode | kilo)',
    '  --version, -v                       Print package version and exit',
    '  --help, -h                          Print this help message and exit',
    '',
  ].join('\n');
}

/** Matches `package.json` `engines.node`: `^22.13.0 || >=24.0.0`. */
export function isSupportedNodeVersion(version: string): boolean {
  const parts = version.split('-')[0].split('.').map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    return false;
  }
  const [major, minor] = parts;
  if (major === 22) {
    return minor >= 13;
  }
  return major >= 24;
}

export function formatConfigSnippet(
  format: ConfigFormat,
  adbPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const env: Record<string, string> = adbPath && adbPath !== 'adb' ? { ADB_PATH: adbPath } : {};
  const baseCommand = platform === 'win32' ? 'cmd' : 'npx';
  const baseArgs = platform === 'win32' ? ['/c', 'npx', '-y', 'devgen-lite'] : ['-y', 'devgen-lite'];

  if (format === 'vscode') {
    return JSON.stringify(
      {
        servers: {
          'devgen-lite': {
            type: 'stdio',
            command: baseCommand,
            args: baseArgs,
            env,
          },
        },
      },
      null,
      2
    );
  }

  if (format === 'kilo') {
    return JSON.stringify(
      {
        mcp: {
          'devgen-lite': {
            type: 'local',
            command: [baseCommand, ...baseArgs],
            enabled: true,
            environment: env,
          },
        },
      },
      null,
      2
    );
  }

  return JSON.stringify(
    {
      mcpServers: {
        'devgen-lite': {
          command: baseCommand,
          args: baseArgs,
          env,
        },
      },
    },
    null,
    2
  );
}

export interface DoctorBridgeLike {
  getAdbPath(): string;
  listDevices(): Promise<DeviceInfo[]>;
  getSdkVersion(serial: string): Promise<number | undefined>;
  supportsShellV2(serial: string): Promise<boolean>;
}

export interface DoctorDeps {
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  bridge?: DoctorBridgeLike;
  probeAdbVersion?: (adbPath: string) => Promise<string>;
}

export interface DoctorResult {
  ok: boolean;
  output: string;
}

async function defaultProbeAdbVersion(adbPath: string): Promise<string> {
  const { stdout } = await execFileAsync(adbPath, ['version'], {
    timeout: 5000,
    windowsHide: true,
  });
  return stdout.split(/\r?\n/)[0]?.trim() || 'unknown';
}

export async function runDoctor(
  options: { printConfig?: ConfigFormat } = {},
  deps: DoctorDeps = {}
): Promise<DoctorResult> {
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const platform = deps.platform ?? process.platform;
  const bridge = deps.bridge ?? new AdbBridge();
  const probeAdbVersion = deps.probeAdbVersion ?? defaultProbeAdbVersion;
  const adbPath = bridge.getAdbPath();

  const lines: string[] = [];
  let ok = true;

  const nodeOk = isSupportedNodeVersion(nodeVersion);
  if (nodeOk) {
    lines.push(`[OK] Node.js v${nodeVersion} (supported: ^22.13.0 || >=24.0.0)`);
  } else {
    ok = false;
    lines.push(`[FAIL] Node.js v${nodeVersion} is unsupported (requires ^22.13.0 || >=24.0.0).`);
  }

  let adbAvailable = false;
  try {
    const versionLine = await probeAdbVersion(adbPath);
    adbAvailable = true;
    lines.push(`[OK] ADB executable: ${adbPath} (${versionLine})`);
  } catch (err) {
    ok = false;
    const reason = err instanceof Error ? err.message : String(err);
    lines.push(`[FAIL] ADB executable not reachable at "${adbPath}": ${reason}`);
    lines.push('       Next step: install Android Platform-Tools, add adb to PATH, or set ADB_PATH.');
  }

  if (adbAvailable) {
    try {
      const devices = await bridge.listDevices();
      const online = devices.filter((d) => d.state === 'device');
      const unauthorized = devices.filter((d) => d.state === 'unauthorized');
      const offline = devices.filter((d) => d.state === 'offline');

      if (devices.length === 0) {
        ok = false;
        lines.push('[FAIL] No Android devices or emulators detected.');
        lines.push('       Next step: enable USB debugging, connect a device (or start an emulator), and run `adb devices`.');
      } else if (online.length === 0) {
        ok = false;
        if (unauthorized.length > 0) {
          lines.push(`[FAIL] ${unauthorized.length} unauthorized device(s) detected: ${unauthorized.map((d) => d.serial).join(', ')}`);
          lines.push('       Next step: unlock the device and accept the USB debugging authorization prompt.');
        }
        if (offline.length > 0) {
          lines.push(`[FAIL] ${offline.length} offline device(s) detected: ${offline.map((d) => d.serial).join(', ')}`);
          lines.push('       Next step: reconnect USB / restart the ADB server (`adb kill-server && adb start-server`).');
        }
      } else {
        lines.push(`[OK] Online Android device(s): ${online.length} (total attached: ${devices.length})`);
        for (const d of online) {
          const [sdkInt, hasShellV2] = await Promise.all([
            bridge.getSdkVersion(d.serial).catch(() => undefined),
            bridge.supportsShellV2(d.serial).catch(() => false),
          ]);
          const cleanRoomSdk = sdkInt !== undefined && CLEAN_ROOM_SUPPORTED_SDK_LEVELS.includes(sdkInt);
          const sdkLabel = sdkInt !== undefined ? `API ${sdkInt}` : 'API unknown';
          const shellLabel = hasShellV2 ? 'shell_v2=yes' : 'shell_v2=no';
          const clipStatus = cleanRoomSdk && hasShellV2
            ? 'clean-room ready'
            : 'clean-room non-ASCII clipboard fail-closed (requires API 34 + shell_v2)';
          lines.push(`     - ${d.serial} [${d.state}] ${sdkLabel} | ${shellLabel} | ${clipStatus}`);
        }
        if (unauthorized.length > 0) {
          lines.push(`[WARN] ${unauthorized.length} additional unauthorized device(s): ${unauthorized.map((d) => d.serial).join(', ')}`);
        }
        if (offline.length > 0) {
          lines.push(`[WARN] ${offline.length} additional offline device(s): ${offline.map((d) => d.serial).join(', ')}`);
        }
      }
    } catch (err) {
      ok = false;
      const reason = err instanceof Error ? err.message : String(err);
      lines.push(`[FAIL] Failed to list ADB devices: ${reason}`);
    }
  }

  lines.push('');
  lines.push('Privacy note: redact raw device serials before sharing this output in public issues (see SECURITY.md).');

  if (options.printConfig) {
    lines.push('');
    lines.push(`# MCP config snippet (${options.printConfig}, ${platform === 'win32' ? 'Windows' : 'POSIX'}, zero disk writes):`);
    lines.push(formatConfigSnippet(options.printConfig, adbPath, platform));
  }

  return {
    ok,
    output: `${lines.join('\n')}\n`,
  };
}
