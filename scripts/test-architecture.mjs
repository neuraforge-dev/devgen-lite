import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const gate = fileURLToPath(new URL('./check-architecture.mjs', import.meta.url));
const server = fs.readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8');
const touch = fs.readFileSync(new URL('../src/touch/touch-engine.ts', import.meta.url), 'utf8');

test('package and lockfile preserve the shared Node runtime and development baseline', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(manifest.engines.node, '^22.13.0 || >=24.0.0');
  assert.equal(lock.packages[''].engines.node, manifest.engines.node);
});

test('runtime guidance and tool descriptions bound observation claims', () => {
  const instructions = fs.readFileSync(new URL('../instructions.md', import.meta.url), 'utf8');
  const runtime = server.match(/const DEVGEN_SERVER_INSTRUCTIONS = `([\s\S]*?)`;/)?.[1];
  assert.ok(runtime, 'Runtime instructions must be available');
  for (const guidance of [runtime, instructions]) {
    assert.doesNotMatch(guidance, /craftsmanship|sub-25ms|sub-5ms|sub-millisecond|zero-token|42 specialized|60fps motion/i);
    assert.match(guidance, /coverage is incomplete/);
    assert.match(guidance, /text tokens/);
  }
  const descriptions = [...server.matchAll(/\bdescription:\s*'((?:\\.|[^'\\])*)'/g)]
    .map(match => match[1]).join('\n');
  assert.doesNotMatch(descriptions,
    /zero-token|zero-overhead|sub-25ms|sub-50ms|validates flagship UX standards|single atomic turn|save up to 75%/i);
  assert.match(descriptions, /Does not verify visual appearance, navigation outcome or flagship UX standards/);
  assert.match(descriptions, /Pixel differences do not establish a ripple/);
  assert.match(descriptions, /not verified transition phases or settled state/);
  assert.match(descriptions, /partial effects can remain on failure/);
});

function replaceOnce(text, before, after) {
  assert.equal(text.split(before).length, 2, `Mutation anchor must occur once: ${before}`);
  return text.replace(before, after);
}

test('maintained guidance uses registered tool names and preserves evidence limits', () => {
  const catalogue = server.slice(server.indexOf('tools: ['), server.indexOf('// 2.'));
  const registered = new Set([...catalogue.matchAll(/name:\s*'(devgen_lite_\w+)'/g)]
    .map(match => match[1]));
  registered.add('devgen_lite_hardware_instrument'); // Registered MCP prompt, not a tool.
  const paths = ['../README.md', '../ARCHITECTURE.md', '../instructions.md',
    '../.agents/skills/devgen-app-learning/SKILL.md'];
  for (const relative of paths) {
    const guidance = fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
    for (const name of guidance.matchAll(/\bdevgen_lite_[a-z_]+\b/g)) {
      assert.ok(registered.has(name[0]), `${relative}: unregistered name ${name[0]}`);
    }
    assert.match(guidance, /automatic frontier resume is not supported/);
    assert.match(guidance, /not clone certification/);
    assert.match(guidance, /evidenceBoundary/);
    assert.match(guidance, /partial effects can remain on failure/);
    assert.doesNotMatch(guidance, /sub-25ms|zero-token|11-dimensional parity verification|single atomic turn/i);
  }
});

function runFixture(t, mutate = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-architecture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src', 'mcp'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'touch'), { recursive: true });
  const files = {
    server: path.join(root, 'src', 'mcp', 'server.ts'),
    touch: path.join(root, 'src', 'touch', 'touch-engine.ts'),
  };
  fs.writeFileSync(files.server, server);
  fs.writeFileSync(files.touch, touch);
  mutate(files, root);
  const result = spawnSync(process.execPath, [gate], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return { status: result.status, output: result.stdout + result.stderr };
}

test('unaltered real-source fixture passes without executing application code', t => {
  const result = runFixture(t);
  assert.equal(result.status, 0, result.output);
});

const failures = [
  ['missing server', files => fs.unlinkSync(files.server), /server.ts not found/],
  ['missing touch engine', files => fs.unlinkSync(files.touch), /Unified device serial resolution/],
  ['comment cannot replace delegation', files => fs.writeFileSync(files.touch,
    touch.replace('return this.bridge.resolveActiveSerial(targetSerial ?? this.defaultSerial);',
      "// ensureSerial( and this.bridge.resolveActiveSerial are not delegation\n return 'fake';")), /must directly return/],
  ['bridge resolution bypass', files => fs.writeFileSync(files.touch,
    touch.replace('this.ensureSerial(serial)', 'this.bridge.resolveActiveSerial(serial)')), /must not bypass/],
  ['missing tools handler', files => fs.writeFileSync(files.server,
    replaceOnce(server, 'setRequestHandler(ListToolsRequestSchema', 'setRequestHandler(OtherSchema')), /Expected exactly one ListTools/],
  ['syntax error', files => fs.writeFileSync(files.server, server + '\nconst broken = ;'), /Invalid TypeScript syntax/],
  ['missing description', files => fs.writeFileSync(files.server,
    replaceOnce(server, "description: 'Take an Android screenshot PNG", "removedDescription: 'Take an Android screenshot PNG")), /literal property: description/],
  ['empty description', files => fs.writeFileSync(files.server,
    server.replace(/description: 'Tap, press-and-hold, swipe, scroll[^\n]+/, "description: '',")), /must not be empty/],
  ['missing input schema', files => fs.writeFileSync(files.server,
    server.replace('inputSchema: {', 'removedSchema: {')), /literal property: inputSchema/],
  ['invalid schema type', files => fs.writeFileSync(files.server,
    server.replace("type: 'object'", "type: 'string'")), /inputSchema must be an object schema/],
  ['duplicate registration name', files => fs.writeFileSync(files.server,
    replaceOnce(server, "name: 'devgen_lite_dispatch_gesture',", "name: 'devgen_lite_capture_screen',")), /Expected exactly 8/],
  ['extra duplicate registration', files => fs.writeFileSync(files.server,
    server.replace('tools: [', "tools: [{ name: 'devgen_lite_dispatch_gesture', description: 'Duplicate', inputSchema: { type: 'object' } },")), /Expected exactly 8/],
  ['9th tool registration', files => fs.writeFileSync(files.server,
    server.replace('tools: [', "tools: [{ name: 'devgen_lite_extra', description: 'Extra', inputSchema: { type: 'object' } },")), /Expected exactly 8/],
  ['missing tools array', files => fs.writeFileSync(files.server,
    server.replace('tools: [', 'removedTools: [')), /literal property: tools/],
  ['7 registrations', files => {
    const start = server.indexOf("            name: 'devgen_lite_dispatch_gesture',");
    const end = server.indexOf("            name: 'devgen_lite_input_keyboard',", start);
    assert.ok(start >= 0 && end > start);
    fs.writeFileSync(files.server, server.slice(0, start) + server.slice(end));
  }, /Expected exactly 8/],
  ['missing motion guidance in capture description', files => fs.writeFileSync(files.server,
    server.replace('use devgen_lite_capture_motion_reel instead', 'use motion capture instead')), /devgen_lite_capture_screen.*missing mandatory guidance/],
  ['missing inspection guidance in capture description', files => fs.writeFileSync(files.server,
    replaceOnce(server, 'use devgen_lite_inspect_screen instead', 'inspect hierarchy')), /devgen_lite_capture_screen.*missing mandatory guidance/],
  ['missing temporal reel guidance', files => fs.writeFileSync(files.server,
    replaceOnce(server, 'deterministic temporal motion reel contact sheet', 'deterministic sequence contact sheet')), /devgen_lite_capture_motion_reel.*missing mandatory guidance/],
  ['guidance elsewhere does not satisfy screen description', files => fs.writeFileSync(files.server,
    server.replace('use devgen_lite_inspect_screen instead', 'use inspection instead')), /devgen_lite_capture_screen.*missing mandatory guidance/],
  ['bloated PROGRESS.md exceeding size limit', (_files, root) => {
    fs.writeFileSync(path.join(root, 'PROGRESS.md'), '# Bloated Step Line Long Content Here To Exceed Size Limit\n'.repeat(100));
  }, /Zero Markdown Bloat violation/],
  ['undeclared handler dispatch label', (_files, root) => {
    const dir = path.join(root, 'src', 'mcp', 'handlers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'touch-handlers.ts'),
      "switch (name) {\n  case 'devgen_lite_legacy_orphan':\n    return undefined;\n}\n");
  }, /outside the declared tool surface/],
  ['stale documented tool count', (_files, root) => {
    fs.writeFileSync(path.join(root, 'PROGRESS.md'), '3. Execution Ready: 14 atomic MCP tools verified and built.\n');
  }, /claims 14 tools/],
  ['undeclared handler argument access', (_files, root) => {
    const dir = path.join(root, 'src', 'mcp', 'handlers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'telemetry-handlers.ts'),
      "export async function handleTelemetryTool(_ctx, name, args) {\n  switch (name) {\n    case 'devgen_lite_get_app_telemetry': {\n      return args.unregisteredFakeProp;\n    }\n  }\n}\n");
  }, /undeclared argument "unregisteredFakeProp"/],
  ['computed element access on args', (_files, root) => {
    const dir = path.join(root, 'src', 'mcp', 'handlers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'telemetry-handlers.ts'),
      "export async function handleTelemetryTool(_ctx, name, args) {\n  switch (name) {\n    case 'devgen_lite_get_app_telemetry': {\n      const key = 'serial';\n      return args[key];\n    }\n  }\n}\n");
  }, /computed element access on "args" is prohibited/],
  ['destructuring on args', (_files, root) => {
    const dir = path.join(root, 'src', 'mcp', 'handlers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'telemetry-handlers.ts'),
      "export async function handleTelemetryTool(_ctx, name, args) {\n  switch (name) {\n    case 'devgen_lite_get_app_telemetry': {\n      const { serial, ...rest } = args;\n      return serial;\n    }\n  }\n}\n");
  }, /destructuring "args" is prohibited/],
  ['Router Cheat Sheet unregistered tool', (_files, root) => {
    const skillDir = path.join(root, '.agents', 'skills', 'devgen-app-learning');
    fs.mkdirSync(skillDir, { recursive: true });
    const realSkill = fs.readFileSync(new URL('../.agents/skills/devgen-app-learning/SKILL.md', import.meta.url), 'utf8');
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'),
      realSkill.replace('- `devgen_lite_get_app_telemetry`:', '- `devgen_lite_fake_tool`:'));
  }, /SKILL.md Tool Routing Cheat Sheet documents unregistered tool: "devgen_lite_fake_tool"/],
  ['Router Cheat Sheet missing tool', (_files, root) => {
    const skillDir = path.join(root, '.agents', 'skills', 'devgen-app-learning');
    fs.mkdirSync(skillDir, { recursive: true });
    const realSkill = fs.readFileSync(new URL('../.agents/skills/devgen-app-learning/SKILL.md', import.meta.url), 'utf8');
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'),
      realSkill.replace(/- `devgen_lite_get_app_telemetry`:[^\n]+\n/, ''));
  }, /SKILL.md Tool Routing Cheat Sheet must document all 8 registered tools/],
];

for (const directory of ['report', 'audit', 'gui', 'dashboard', 'export']) {
  failures.push([`prohibited ${directory} directory`, (_files, root) =>
    fs.mkdirSync(path.join(root, 'src', directory)), /Prohibited directory found/]);
}
for (const name of ['devgen_close_session', 'link-sense', 'devgen_hunt_bugs', 'devgen_export_report', 'devgen_execute_intent']) {
  failures.push([`prohibited ${name} tool`, files => fs.writeFileSync(files.server,
    replaceOnce(server, "name: 'devgen_lite_dispatch_gesture',", `name : "${name}",`)), /Prohibited tool registered/]);
}
for (const [name, mutate, message] of failures) {
  test(`gate rejects ${name}`, t => {
    const result = runFixture(t, mutate);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, message);
  });
}

test('comments, unrelated strings, prompts and formatting do not become registrations', t => {
  const result = runFixture(t, files => fs.writeFileSync(files.server,
    server.replace('setRequestHandler(ListToolsRequestSchema', 'setRequestHandler(\n ListToolsRequestSchema')
      .replace("name: 'devgen_lite_dispatch_gesture',", '"name" : `devgen_lite_dispatch_gesture`,') +
    '\n// name: "devgen_close_session"\nconst decoy = "name: \'devgen_export_report\'";\n'));
  assert.equal(result.status, 0, result.output);
});

test('dispatch_gesture and input_keyboard inputSchemas declare partitioned actions and clean parameters', () => {
  const dispatchBlock = server.slice(server.indexOf("name: 'devgen_lite_dispatch_gesture'"), server.indexOf("name: 'devgen_lite_input_keyboard'"));
  const dispatchProps = [...dispatchBlock.matchAll(/^\s{16}(\w+):\s*\{/gm)].map(m => m[1]);
  const expectedDispatchParams = [
    'action', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'targetLabel',
    'desc', 'resourceId', 'targetTag', 'className', 'durationMs',
    'direction', 'velocity', 'curved', 'arcFactor', 'centerX', 'centerY', 'distance',
    'angleDegrees', 'startX', 'startY', 'distanceFactor', 'refreshRateHz',
    'settle', 'settleTimeoutMs', 'inspectFeedback', 'radius', 'targetPackage', 'serial',
  ];
  for (const param of expectedDispatchParams) {
    assert.ok(dispatchProps.includes(param), `Missing schema parameter in devgen_lite_dispatch_gesture: ${param}`);
  }
  for (const removed of ['text', 'keyCode', 'autoFocus', 'dismissKeyboard', 'submit', 'pressEnter', 'clearFirst', 'clearCount', 'verifyDelivery', 'endX', 'endY', 'toX', 'toY', 'tag', 'testTag']) {
    assert.ok(!dispatchProps.includes(removed), `Removed/keyboard parameter must not appear on devgen_lite_dispatch_gesture: ${removed}`);
  }
  const enumMatch = dispatchBlock.match(/enum:\s*\[([\s\S]*?)\]/);
  assert.ok(enumMatch, 'Expected action enum in devgen_lite_dispatch_gesture schema');
  const enums = [...enumMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  for (const act of ['tap', 'press_and_hold', 'swipe', 'scroll', 'scroll_up', 'scroll_down', 'scroll_left', 'scroll_right', 'fling', 'pinch']) {
    assert.ok(enums.includes(act), `Missing action enum in devgen_lite_dispatch_gesture: ${act}`);
  }
  assert.match(dispatchBlock, /finger swipe movement \(not viewport scroll direction\)/i);
  assert.match(dispatchBlock, /scroll_down drags finger downward/i);
  assert.match(dispatchBlock, /scroll_up drags finger upward/i);
  assert.match(dispatchBlock, /Cardinal finger-movement direction for swipe\/fling\/scroll/i);

  const kbdBlock = server.slice(server.indexOf("name: 'devgen_lite_input_keyboard'"), server.indexOf("name: 'devgen_lite_inspect_screen'"));
  const kbdProps = [...kbdBlock.matchAll(/^\s{16}(\w+):\s*\{/gm)].map(m => m[1]);
  const expectedKbdParams = [
    'action', 'text', 'keyCode', 'autoFocus', 'clearFirst', 'clearCount', 'submit',
    'dismissKeyboard', 'verifyDelivery', 'targetLabel', 'desc', 'resourceId', 'targetTag',
    'className', 'settle', 'settleTimeoutMs', 'targetPackage', 'serial',
  ];
  for (const param of expectedKbdParams) {
    assert.ok(kbdProps.includes(param), `Missing schema parameter in devgen_lite_input_keyboard: ${param}`);
  }
  for (const excluded of ['x', 'y', 'x1', 'y1', 'x2', 'y2', 'direction', 'durationMs', 'inspectFeedback', 'radius', 'tag', 'testTag', 'pressEnter']) {
    assert.ok(!kbdProps.includes(excluded), `Pointer/alias parameter must not appear on devgen_lite_input_keyboard: ${excluded}`);
  }
  const kbdEnumMatch = kbdBlock.match(/enum:\s*\[([\s\S]*?)\]/);
  assert.ok(kbdEnumMatch, 'Expected action enum in devgen_lite_input_keyboard schema');
  assert.deepEqual([...kbdEnumMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]), ['text', 'key', 'dismiss_keyboard']);
});