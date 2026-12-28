import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android-helpers', 'dex-manifest.json');
const CANONICAL_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const DEX_MAGIC_REGEX = /^dex\n\d{3}\0$/;
const ALLOWLIST_REGEX = /const\s+TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST(?:\s*:[^=]+)?\s*=\s*Object\.freeze\(\s*\[([^\]]*)\]\s*\)/;
const ACTIVE_TARGET_CONST_REGEX = /const\s+ACTIVE_CLIP_TARGET(?:\s*:[^=]+)?\s*=\s*'([^']+)'/;

function extractAndVerifyDexPayload({ rootDir, name, label, tsWrapper, base64Constant, expected, allowSkipIfMissing }) {
  if (!expected || !expected.sha256 || !expected.byteSize || !expected.dexVersion) {
    throw new Error(`Manifest target "${label}" for ${name} is incomplete.`);
  }

  const wrapperPath = path.join(rootDir, tsWrapper);
  if (!fs.existsSync(wrapperPath)) {
    if (allowSkipIfMissing) {
      console.log(`DEX manifest skipped: ${name} [${label}] (wrapper payload unavailable)`);
      return { name, target: label, status: 'skipped_unavailable' };
    }
    throw new Error(`Missing wrapper file for ${name} (${label}): ${tsWrapper}`);
  }

  const source = fs.readFileSync(wrapperPath, 'utf8');
  const regex = new RegExp(`const\\s+${base64Constant}\\s*=\\s*\\r?\\n?\\s*'([^']*)'`);
  const match = regex.exec(source);
  if (!match) {
    throw new Error(`Could not locate ${base64Constant} in ${tsWrapper}`);
  }

  const b64 = match[1];
  if (b64.length === 0 || !CANONICAL_BASE64_REGEX.test(b64)) {
    throw new Error(`Invalid or non-canonical Base64 payload for ${name} (${label}).`);
  }

  const bytes = Buffer.from(b64, 'base64');
  if (bytes.toString('base64') !== b64) {
    throw new Error(`Non-canonical Base64 padding bits in ${name} (${label}).`);
  }

  const magic = bytes.subarray(0, 8).toString('ascii');
  if (bytes.length < 8 || !DEX_MAGIC_REGEX.test(magic)) {
    throw new Error(`Invalid DEX magic in ${name} (${label}): ${JSON.stringify(magic)}`);
  }

  const dexVersion = magic.slice(4, 7);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  if (sha256 !== expected.sha256 || bytes.length !== expected.byteSize || dexVersion !== expected.dexVersion) {
    throw new Error(
      `DEX manifest mismatch for ${name} (${label}): ` +
      `got version=${dexVersion} bytes=${bytes.length} sha256=${sha256}, ` +
      `expected version=${expected.dexVersion} bytes=${expected.byteSize} sha256=${expected.sha256}`
    );
  }

  console.log(
    `DEX manifest verified: ${name} [${label}] (DEX ${dexVersion}, ${bytes.length} B, sha256=${sha256})`
  );
  return { name, target: label, status: 'verified', dexVersion, byteSize: bytes.length, sha256 };
}

/**
 * Extracts the body of a named function declaration using brace depth matching so per-function
 * ordering checks cannot accidentally match calls inside a sibling function.
 */
function extractFunctionBody(source, fnName) {
  const sigRegex = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(`);
  const match = sigRegex.exec(source);
  if (!match) return undefined;
  const openBrace = source.indexOf('{', match.index);
  if (openBrace < 0) return undefined;
  let depth = 0;
  for (let i = openBrace; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(openBrace + 1, i);
      }
    }
  }
  return undefined;
}

function assertSdkCheckBeforeDeploy(source, fnName) {
  const body = extractFunctionBody(source, fnName);
  if (!body) {
    throw new Error(
      `Support-boundary policy violation: could not locate ${fnName}() in clipboard-helper.ts.`
    );
  }
  const sdkCheckIdx = body.indexOf('await assertSupportedCleanRoomSdk(bridge, serial, options);');
  const deployIdx = body.indexOf('await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);');
  if (sdkCheckIdx < 0 || deployIdx < 0 || sdkCheckIdx > deployIdx) {
    throw new Error(
      `Support-boundary policy violation: ${fnName}() must enforce assertSupportedCleanRoomSdk strictly before ensureDeployerSafe.`
    );
  }
}

/**
 * Parses the frozen string-array entries inside `TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST`.
 * Rejects comments, dynamic expressions, malformed empty entries, or non-hex values so only
 * exact 64-char lowercase SHA-256 literals (with at most one trailing comma) pass.
 */
function parseFrozenAllowlist(allowlistBody) {
  const trimmed = allowlistBody.trim();
  if (trimmed.length === 0) return [];
  const body = trimmed.endsWith(',') ? trimmed.slice(0, -1).trim() : trimmed;
  if (body.length === 0 || body.endsWith(',')) {
    throw new Error('Invalid TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST syntax: malformed empty entry.');
  }
  const entries = [];
  for (const rawItem of body.split(',')) {
    const item = rawItem.trim();
    if (item.length === 0) {
      throw new Error('Invalid TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST syntax: malformed empty entry.');
    }
    const m = /^'([0-9a-f]{64})'$/.exec(item) ?? /^"([0-9a-f]{64})"$/.exec(item);
    if (!m) {
      throw new Error(
        `Invalid TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST entry: ${JSON.stringify(item)}. Expected exact 64-char lowercase hex SHA-256 string literals only.`
      );
    }
    entries.push(m[1]);
  }
  return entries;
}

/**
 * Verifies that DevGenClip's manifest `activeTarget` agrees with the static production
 * configuration across `clipboard-helper.ts`, `touch-engine.ts`, and `adb-bridge.ts`:
 * - Exact allowlist pin matching `manifest.cleanRoom.sha256` (no extras, no legacy hash).
 * - Routing gated by `ClipboardHelper.isCleanRoomTargetActive()`.
 * - Strict fail-closed `shell_v2` enforcement with no silent fallback to `legacyEmbedded`.
 */
export function verifyProductionTargetConsistency(rootDir, manifest) {
  const clip = manifest.helpers?.DevGenClip;
  if (!clip) {
    throw new Error('dex-manifest.json is missing helpers.DevGenClip.');
  }
  const wrapperPath = path.join(rootDir, clip.tsWrapper);
  if (!fs.existsSync(wrapperPath)) {
    throw new Error(`Missing production wrapper for target consistency check: ${clip.tsWrapper}`);
  }
  const source = fs.readFileSync(wrapperPath, 'utf8');
  const allowlistMatch = ALLOWLIST_REGEX.exec(source);
  if (!allowlistMatch) {
    throw new Error(`Could not locate frozen TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST in ${clip.tsWrapper}.`);
  }
  const allowlistEntries = parseFrozenAllowlist(allowlistMatch[1]);
  const isAllowlistEmpty = allowlistEntries.length === 0;
  const activeTargetConstMatch = ACTIVE_TARGET_CONST_REGEX.exec(source);
  if (activeTargetConstMatch && activeTargetConstMatch[1] !== clip.activeTarget) {
    throw new Error(
      `Production target mismatch: ACTIVE_CLIP_TARGET is "${activeTargetConstMatch[1]}" but manifest activeTarget is "${clip.activeTarget}".`
    );
  }
  const usesLegacySetClipboard = /static\s+async\s+setClipboard[\s\S]*?ensureDeployerSafe\(legacyDeployer/.test(source);

  if (clip.activeTarget === 'legacyEmbedded') {
    if (!isAllowlistEmpty) {
      throw new Error(
        'Production target mismatch: manifest activeTarget is "legacyEmbedded" but TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST is non-empty.'
      );
    }
    if (!usesLegacySetClipboard) {
      throw new Error(
        'Production target mismatch: manifest activeTarget is "legacyEmbedded" but ClipboardHelper.setClipboard does not use legacyDeployer.'
      );
    }
    return { activeTarget: 'legacyEmbedded', allowlistEmpty: true };
  }

  if (clip.activeTarget === 'cleanRoom') {
    if (isAllowlistEmpty) {
      throw new Error(
        'Production target mismatch: manifest activeTarget is "cleanRoom" but TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST is empty.'
      );
    }
    if (!activeTargetConstMatch || activeTargetConstMatch[1] !== 'cleanRoom') {
      throw new Error(
        'Production target mismatch: manifest activeTarget is "cleanRoom" but ACTIVE_CLIP_TARGET is not explicitly set to "cleanRoom".'
      );
    }
    const expectedCleanSha = clip.cleanRoom?.sha256;
    if (!expectedCleanSha || !/^[0-9a-f]{64}$/.test(expectedCleanSha)) {
      throw new Error('Manifest cleanRoom.sha256 is missing or invalid for active cleanRoom target.');
    }
    if (clip.legacyEmbedded?.sha256 && allowlistEntries.includes(clip.legacyEmbedded.sha256)) {
      throw new Error(
        'Production target mismatch: TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST must never contain the legacyEmbedded SHA-256.'
      );
    }
    if (allowlistEntries.length !== 1 || allowlistEntries[0] !== expectedCleanSha) {
      throw new Error(
        `Production target mismatch: TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST must contain exactly [${expectedCleanSha}], got [${allowlistEntries.join(', ')}].`
      );
    }

    // Verify clean-room routing + strict fail-closed shell_v2 enforcement (no silent legacy fallback)
    const enginePath = path.join(rootDir, 'src', 'touch', 'touch-engine.ts');
    if (!fs.existsSync(enginePath)) {
      throw new Error('Missing src/touch/touch-engine.ts for cleanRoom routing and fail-closed verification.');
    }
    const engineSource = fs.readFileSync(enginePath, 'utf8');
    if (!/const\s+cleanRoomTargetActive\s*=\s*ClipboardHelper\.isCleanRoomTargetActive\(\)/.test(engineSource)) {
      throw new Error(
        'Production target mismatch: TouchEngine.inputText must derive clean-room routing from ClipboardHelper.isCleanRoomTargetActive().'
      );
    }
    if (
      !/if\s*\(\s*err\.message\s*===\s*SHELL_V2_UNAVAILABLE_MESSAGE\s*\)[\s\S]{0,400}SHELL_V2_UNAVAILABLE[\s\S]{0,300}throw\s+new\s+TextInputError/.test(
        engineSource
      )
    ) {
      throw new Error(
        'Fail-closed policy violation: TouchEngine.inputText must fail closed with TextInputError and SHELL_V2_UNAVAILABLE when shell_v2 is unavailable.'
      );
    }
    const catchBlockMatch =
      /setClipboardWithStdin\([\s\S]*?catch\s*\(\s*err\s*\)\s*\{([\s\S]*?)\n\s{6}\}\s*\n\s{6}if\s*\(\s*setOk\s*\)/.exec(
        engineSource
      );
    if (!catchBlockMatch || /ClipboardHelper\.setClipboard\s*\(/.test(catchBlockMatch[1])) {
      throw new Error(
        'Fail-closed policy violation: TouchEngine.inputText must never silently fall back to legacy ClipboardHelper.setClipboard() on clean-room error.'
      );
    }

    const bridgePath = path.join(rootDir, 'src', 'device', 'adb-bridge.ts');
    if (!fs.existsSync(bridgePath)) {
      throw new Error('Missing src/device/adb-bridge.ts for shell_v2 fail-closed verification.');
    }
    const bridgeSource = fs.readFileSync(bridgePath, 'utf8');
    if (!/if\s*\(\s*!hasShellV2\s*\)\s*\{\s*throw\s+new\s+Error\(\s*SHELL_V2_UNAVAILABLE_MESSAGE\s*\)/.test(bridgeSource)) {
      throw new Error(
        'Fail-closed policy violation: AdbBridge.executeShellWithStdinResult must throw SHELL_V2_UNAVAILABLE_MESSAGE when shell_v2 is unavailable.'
      );
    }
    const runtimeConstsPath = path.join(rootDir, 'src', 'device', 'runtime-constants.ts');
    const sdkSource = fs.existsSync(runtimeConstsPath)
      ? fs.readFileSync(runtimeConstsPath, 'utf8')
      : bridgeSource;
    if (
      !/const\s+CLEAN_ROOM_SUPPORTED_SDK_LEVELS(?:\s*:[^=]+)?\s*=\s*Object\.freeze\(\s*\[\s*34\s*\]\s*\)/.test(
        sdkSource
      )
    ) {
      throw new Error(
        'Support-boundary policy violation: CLEAN_ROOM_SUPPORTED_SDK_LEVELS must be restricted strictly to [34].'
      );
    }
    assertSdkCheckBeforeDeploy(source, 'setClipboardWithStdinWithAllowlist');
    assertSdkCheckBeforeDeploy(source, 'clearClipboardDetailWithAllowlist');
    if (
      !/err\.code\s*===\s*'UNSUPPORTED_API_LEVEL'[\s\S]{0,300}reason:\s*'UNSUPPORTED_API_LEVEL'[\s\S]{0,200}throw\s+new\s+TextInputError/.test(
        engineSource
      )
    ) {
      throw new Error(
        'Support-boundary policy violation: TouchEngine.inputText must fail closed with TextInputError and UNSUPPORTED_API_LEVEL on unsupported devices.'
      );
    }

    return { activeTarget: 'cleanRoom', allowlistEmpty: false, allowlistCount: allowlistEntries.length };
  }

  throw new Error(`Unsupported manifest activeTarget for DevGenClip: ${JSON.stringify(clip.activeTarget)}`);
}

/**
 * Verifies embedded helper DEX Base64 payloads against android-helpers/dex-manifest.json
 * without requiring a local JDK or Android SDK.
 * - Verifies every helper's active target (skipping only absent `pinned_legacy_no_source` payloads).
 * - Independently verifies `cleanRoom` whenever it declares `tsWrapper` and `base64Constant`,
 *   ensuring it differs from `legacyEmbedded`.
 * - Verifies manifest `activeTarget` matches production configuration in `clipboard-helper.ts`.
 */
export function verifyEmbeddedDexManifest(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const manifestPath = options.manifestPath ?? MANIFEST_PATH;
  const checkConsistency = options.checkConsistency ?? true;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = Object.entries(manifest.helpers ?? {});
  if (entries.length === 0) {
    throw new Error('dex-manifest.json declares no helpers.');
  }

  const results = [];
  for (const [name, helper] of entries) {
    const activeLabel = helper.activeTarget === 'cleanRoom' ? 'cleanRoom' : 'legacyEmbedded';
    const active = activeLabel === 'cleanRoom' ? helper.cleanRoom : helper.legacyEmbedded;
    const activeResult = extractAndVerifyDexPayload({
      rootDir,
      name,
      label: activeLabel,
      tsWrapper: active?.tsWrapper ?? helper.tsWrapper,
      base64Constant: active?.base64Constant ?? helper.base64Constant,
      expected: active,
      allowSkipIfMissing: active?.status === 'pinned_legacy_no_source',
    });
    results.push(activeResult);

    // Independently verify inactive packaged clean-room payload whenever declared
    if (helper.cleanRoom?.tsWrapper && helper.cleanRoom?.base64Constant && activeLabel !== 'cleanRoom') {
      const cleanResult = extractAndVerifyDexPayload({
        rootDir,
        name,
        label: 'cleanRoom',
        tsWrapper: helper.cleanRoom.tsWrapper,
        base64Constant: helper.cleanRoom.base64Constant,
        expected: helper.cleanRoom,
        allowSkipIfMissing: false,
      });
      if (helper.legacyEmbedded?.sha256 && cleanResult.sha256 === helper.legacyEmbedded.sha256) {
        throw new Error(`Clean-room DEX payload for ${name} must not equal the legacyEmbedded payload.`);
      }
      results.push(cleanResult);
    }
  }

  if (checkConsistency) {
    const consistency = verifyProductionTargetConsistency(rootDir, manifest);
    console.log(
      `Production target consistency verified: activeTarget=${consistency.activeTarget} (allowlistEmpty=${consistency.allowlistEmpty})`
    );
    for (const helperSpec of [
      {
        name: 'DevGenInspect',
        className: 'InspectHelper',
        executionMethod: 'dumpHierarchyWithConfig',
        sdkProbeMethod: 'isCleanRoomSdkSupported',
        activeConst: 'ACTIVE_INSPECT_TARGET',
        allowlistConst: 'TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST',
        cleanRoomWrapper: 'src/touch/clean-room-inspect-dex.ts',
        cleanRoomConst: 'CLEAN_ROOM_INSPECT_DEX_BASE64',
        requireSdkCheckBeforeDeploy: true,
        requireCleanRoomAllowlistBinding: false,
        forbidCallerConfigOverride: false,
      },
      {
        name: 'DevGenPinch',
        className: 'PinchHelper',
        executionMethod: 'pinch',
        sdkProbeMethod: 'probeCleanRoomSdk',
        activeConst: 'ACTIVE_PINCH_TARGET',
        allowlistConst: 'TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST',
        preparedAllowlistConst: 'PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST',
        cleanRoomWrapper: 'src/touch/clean-room-pinch-dex.ts',
        cleanRoomConst: 'CLEAN_ROOM_PINCH_DEX_BASE64',
        requireSdkCheckBeforeDeploy: true,
        requireCleanRoomAllowlistBinding: true,
        forbidCallerConfigOverride: true,
        requirePinchErrorPropagation: true,
      },
    ]) {
      const helperConsistency = verifyHelperTargetConsistency(rootDir, manifest, helperSpec);
      console.log(
        `Helper target consistency verified: ${helperSpec.name} activeTarget=${helperConsistency.activeTarget} (allowlistEmpty=${helperConsistency.allowlistEmpty})`
      );
    }
    const sliceConsistency = verifySliceHelperConsistency(rootDir, manifest);
    console.log(
      `Helper target consistency verified: DevGenSlice activeTarget=${sliceConsistency.activeTarget} (requireSha256=true, chmod444=${sliceConsistency.chmod444Verified})`
    );
  }

  return results;
}

function parseTsSource(filePath, content) {
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (sourceFile.parseDiagnostics.length > 0) {
    throw new Error(`Invalid TypeScript syntax in ${filePath}.`);
  }
  return sourceFile;
}

function collectAstDescendants(root, predicate) {
  const matches = [];
  function visit(node) {
    if (predicate(node)) matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return matches;
}

function isExportedStatement(stmt) {
  return (
    Array.isArray(stmt.modifiers) &&
    stmt.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

function findTopLevelVariable(sourceFile, name) {
  const matches = [];
  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === name) {
        matches.push({ decl, exported: isExportedStatement(stmt) });
      }
    }
  }
  return matches;
}

function readStringLiteralNode(node, label) {
  if (!node || !ts.isStringLiteral(node)) {
    throw new Error(`Invalid ${label}: expected a string literal.`);
  }
  return node.text;
}

function readFrozenAllowlistAst(decl, label) {
  const init = decl.initializer;
  if (
    !init ||
    !ts.isCallExpression(init) ||
    !ts.isPropertyAccessExpression(init.expression) ||
    !ts.isIdentifier(init.expression.expression) ||
    init.expression.expression.text !== 'Object' ||
    init.expression.name.text !== 'freeze' ||
    init.arguments.length !== 1 ||
    !ts.isArrayLiteralExpression(init.arguments[0])
  ) {
    throw new Error(`Could not locate frozen ${label} initialized via Object.freeze([...]).`);
  }
  const entries = [];
  for (const elem of init.arguments[0].elements) {
    if (elem.kind === ts.SyntaxKind.OmittedExpression) {
      throw new Error(`Invalid ${label} syntax: malformed empty entry.`);
    }
    if (!ts.isStringLiteral(elem) || !/^[0-9a-f]{64}$/.test(elem.text)) {
      throw new Error(
        `Invalid ${label} entry: expected exact 64-char lowercase hex SHA-256 string literals only.`
      );
    }
    entries.push(elem.text);
  }
  return entries;
}

function findClassMethod(sourceFile, className, methodName) {
  const classes = sourceFile.statements.filter(
    (s) => ts.isClassDeclaration(s) && s.name?.text === className
  );
  if (classes.length !== 1) return undefined;
  const methods = classes[0].members.filter(
    (m) => ts.isMethodDeclaration(m) && m.name && ts.isIdentifier(m.name) && m.name.text === methodName
  );
  return methods.length === 1 ? methods[0] : undefined;
}

function findTopLevelFunction(sourceFile, fnName) {
  const matches = sourceFile.statements.filter(
    (s) => ts.isFunctionDeclaration(s) && s.name?.text === fnName
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function unwrapCallTargetName(callExpr) {
  if (ts.isIdentifier(callExpr.expression)) return callExpr.expression.text;
  if (ts.isPropertyAccessExpression(callExpr.expression)) return callExpr.expression.name.text;
  return undefined;
}

function assertCleanRoomDeployerRequiresSha256Ast(
  sourceFile,
  helperName,
  fnName = 'getOrCreateCleanRoomDeployer',
  expectedIdentifiers = undefined
) {
  const fn = findTopLevelFunction(sourceFile, fnName);
  if (!fn || !fn.body) {
    throw new Error(
      `Helper ${helperName} must define ${fnName}() constructing its clean-room DexDeployer with requireSha256: true.`
    );
  }
  const newDeployers = collectAstDescendants(
    fn.body,
    (node) =>
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'DexDeployer'
  );
  if (newDeployers.length !== 1) {
    throw new Error(
      `Helper ${helperName} ${fnName}() must construct exactly one new DexDeployer({...}).`
    );
  }
  const args = newDeployers[0].arguments ?? [];
  if (args.length !== 1 || !ts.isObjectLiteralExpression(args[0])) {
    throw new Error(
      `Helper ${helperName} clean-room DexDeployer must receive an object literal config.`
    );
  }
  const configObj = args[0];
  const findProp = (name) =>
    configObj.properties.filter(
      (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name
    );
  const shaProps = findProp('requireSha256');
  if (shaProps.length !== 1 || shaProps[0].initializer.kind !== ts.SyntaxKind.TrueKeyword) {
    throw new Error(
      `Helper ${helperName} must set literal requireSha256: true on the clean-room DexDeployer inside ${fnName}().`
    );
  }
  const remoteProps = findProp('remotePath');
  const base64Props = findProp('base64');
  if (remoteProps.length !== 1 || base64Props.length !== 1) {
    throw new Error(
      `Helper ${helperName} clean-room DexDeployer must explicitly specify remotePath and base64.`
    );
  }
  if (expectedIdentifiers?.remotePath) {
    if (!ts.isIdentifier(remoteProps[0].initializer) || remoteProps[0].initializer.text !== expectedIdentifiers.remotePath) {
      throw new Error(
        `Helper ${helperName} clean-room DexDeployer remotePath must reference ${expectedIdentifiers.remotePath}.`
      );
    }
  }
  if (expectedIdentifiers?.base64) {
    if (!ts.isIdentifier(base64Props[0].initializer) || base64Props[0].initializer.text !== expectedIdentifiers.base64) {
      throw new Error(
        `Helper ${helperName} clean-room DexDeployer base64 must reference ${expectedIdentifiers.base64}.`
      );
    }
  }
  return { fn, newDeployer: newDeployers[0] };
}

function assertSdkCheckBeforeCleanRoomDeployAst(sourceFile, spec) {
  const probeMethod = findClassMethod(sourceFile, spec.className, spec.sdkProbeMethod);
  if (!probeMethod || !probeMethod.body) {
    throw new Error(
      `Support-boundary policy violation: could not locate ${spec.className}.${spec.sdkProbeMethod}().`
    );
  }
  const sdkVersionCalls = collectAstDescendants(
    probeMethod.body,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'getSdkVersion'
  );
  const supportedIncludesCalls = collectAstDescendants(
    probeMethod.body,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'includes' &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'CLEAN_ROOM_SUPPORTED_SDK_LEVELS'
  );
  if (sdkVersionCalls.length < 1 || supportedIncludesCalls.length < 1) {
    throw new Error(
      `Support-boundary policy violation: ${spec.className}.${spec.sdkProbeMethod}() must call getSdkVersion() and check CLEAN_ROOM_SUPPORTED_SDK_LEVELS.includes(...).`
    );
  }

  const execMethod = findClassMethod(sourceFile, spec.className, spec.executionMethod);
  if (!execMethod || !execMethod.body) {
    throw new Error(
      `Support-boundary policy violation: could not locate ${spec.className}.${spec.executionMethod}().`
    );
  }
  const cleanRoomIfs = collectAstDescendants(execMethod.body, (node) => {
    if (!ts.isIfStatement(node)) return false;
    const expr = node.expression;
    if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) {
      return false;
    }
    const rightIsCleanRoom = ts.isStringLiteral(expr.right) && expr.right.text === 'cleanRoom';
    if (!rightIsCleanRoom) return false;
    if (ts.isIdentifier(expr.left)) return expr.left.text === spec.activeConst;
    return (
      ts.isPropertyAccessExpression(expr.left) && expr.left.name.text === 'activeTarget'
    );
  });
  if (cleanRoomIfs.length !== 1) {
    throw new Error(
      `Support-boundary policy violation: ${spec.className}.${spec.executionMethod}() must contain exactly one cleanRoom guard branch.`
    );
  }
  const cleanIf = cleanRoomIfs[0];
  const probeCalls = collectAstDescendants(
    cleanIf.thenStatement,
    (node) => ts.isCallExpression(node) && unwrapCallTargetName(node) === spec.sdkProbeMethod
  );
  const validateCalls = collectAstDescendants(
    cleanIf.thenStatement,
    (node) =>
      ts.isCallExpression(node) && unwrapCallTargetName(node) === 'validateCleanRoomHelperArtifact'
  );
  const createDeployerCalls = collectAstDescendants(
    cleanIf.thenStatement,
    (node) =>
      ts.isCallExpression(node) && unwrapCallTargetName(node) === 'getOrCreateCleanRoomDeployer'
  );
  if (probeCalls.length !== 1 || validateCalls.length !== 1 || createDeployerCalls.length !== 1) {
    throw new Error(
      `Support-boundary policy violation: ${spec.className}.${spec.executionMethod}() cleanRoom branch must call ${spec.sdkProbeMethod}(), validateCleanRoomHelperArtifact(), and getOrCreateCleanRoomDeployer().`
    );
  }
  if (!(probeCalls[0].end <= validateCalls[0].pos && validateCalls[0].end <= createDeployerCalls[0].pos)) {
    throw new Error(
      `Support-boundary policy violation: ${spec.name} must enforce ${spec.sdkProbeMethod}() strictly before validateCleanRoomHelperArtifact() and getOrCreateCleanRoomDeployer().`
    );
  }
  if (spec.requireCleanRoomAllowlistBinding) {
    const arg = validateCalls[0].arguments[0];
    if (!arg || !ts.isObjectLiteralExpression(arg)) {
      throw new Error(
        `Trust-boundary policy violation: ${spec.name} validateCleanRoomHelperArtifact() must receive an object literal.`
      );
    }
    const allowlistProp = arg.properties.find(
      (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'allowlist'
    );
    if (
      !allowlistProp ||
      !ts.isIdentifier(allowlistProp.initializer) ||
      allowlistProp.initializer.text !== spec.allowlistConst
    ) {
      throw new Error(
        `Trust-boundary policy violation: ${spec.name} must bind validateCleanRoomHelperArtifact allowlist strictly to module-private ${spec.allowlistConst}.`
      );
    }
    const artifactProp = arg.properties.find(
      (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'artifact'
    );
    if (
      !artifactProp ||
      !ts.isCallExpression(artifactProp.initializer) ||
      unwrapCallTargetName(artifactProp.initializer) !== 'getInternalCleanRoomCandidate'
    ) {
      throw new Error(
        `Trust-boundary policy violation: ${spec.name} must source its clean-room artifact strictly from getInternalCleanRoomCandidate().`
      );
    }
  }
  const ensureDeployedCalls = collectAstDescendants(
    execMethod.body,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'activeDeployer' &&
      node.expression.name.text === 'ensureDeployed'
  );
  if (ensureDeployedCalls.length !== 1 || ensureDeployedCalls[0].pos < cleanIf.end) {
    throw new Error(
      `Support-boundary policy violation: ${spec.name} must call activeDeployer.ensureDeployed() strictly after the cleanRoom SDK compatibility branch.`
    );
  }
}

function assertPinchErrorPropagationAst(engineSourceFile) {
  const pinchMethod = findClassMethod(engineSourceFile, 'TouchEngine', 'pinch');
  if (!pinchMethod || !pinchMethod.body) {
    throw new Error('Fail-closed policy violation: could not locate TouchEngine.pinch().');
  }
  const pinchCalls = collectAstDescendants(
    pinchMethod.body,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'PinchHelper' &&
      node.expression.name.text === 'pinch'
  );
  if (pinchCalls.length !== 1) {
    throw new Error('Fail-closed policy violation: TouchEngine.pinch() must invoke PinchHelper.pinch() exactly once.');
  }
  // Ensure no surrounding try/catch in TouchEngine.pinch() swallows errors into parallel-swipe fallback.
  let current = pinchCalls[0].parent;
  while (current && current !== pinchMethod) {
    if (ts.isTryStatement(current) && current.catchClause) {
      const catchBlock = current.catchClause.block;
      const hasFallbackShell = collectAstDescendants(
        catchBlock,
        (n) =>
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === 'executeShell'
      );
      const assignsFlag = collectAstDescendants(
        catchBlock,
        (n) =>
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(n.left) &&
          n.left.text === 'dispatchedViaDualPointer'
      );
      const lastStmt = catchBlock.statements[catchBlock.statements.length - 1];
      const unconditionallyRethrows = lastStmt !== undefined && ts.isThrowStatement(lastStmt);
      if (hasFallbackShell.length > 0 || assignsFlag.length > 0 || !unconditionallyRethrows) {
        throw new Error(
          'Fail-closed policy violation: TouchEngine.pinch() must not catch and swallow PinchHelper.pinch() errors into parallel_swipe_fallback.'
        );
      }
    }
    current = current.parent;
  }
}

/**
 * Verifies manifest-to-wrapper consistency for DevGenInspect and DevGenPinch using the TypeScript AST:
 * - Active target constant matches manifest `activeTarget`.
 * - Module-private frozen allowlist is empty while `legacyEmbedded`, or pinned to the exact single
 *   cleanRoom SHA-256 (and never matches the legacyEmbedded digest) when `cleanRoom`.
 * - Clean-room `DexDeployer` inside `getOrCreateCleanRoomDeployer()` enforces literal `requireSha256: true`.
 * - SDK compatibility check strictly precedes clean-room validation, deployer creation, and deployment.
 * - For `DevGenPinch`, enforces no caller-supplied config override, private prepared allowlist parity,
 *   and zero error swallowing in `TouchEngine.pinch()`.
 */
export function verifyHelperTargetConsistency(rootDir, manifest, spec) {
  const helper = manifest.helpers?.[spec.name];
  if (!helper) {
    throw new Error(`dex-manifest.json is missing helpers.${spec.name}.`);
  }
  const wrapperPath = path.join(rootDir, helper.tsWrapper);
  if (!fs.existsSync(wrapperPath)) {
    throw new Error(`Missing helper wrapper for ${spec.name}: ${helper.tsWrapper}`);
  }
  const source = fs.readFileSync(wrapperPath, 'utf8');
  const sourceFile = parseTsSource(helper.tsWrapper, source);

  const activeVars = findTopLevelVariable(sourceFile, spec.activeConst);
  if (activeVars.length !== 1) {
    throw new Error(`Could not locate top-level ${spec.activeConst} in ${helper.tsWrapper}.`);
  }
  const activeValue = readStringLiteralNode(activeVars[0].decl.initializer, spec.activeConst);
  if (activeValue !== helper.activeTarget) {
    throw new Error(
      `Helper target mismatch for ${spec.name}: ${spec.activeConst} is "${activeValue}" but manifest activeTarget is "${helper.activeTarget}".`
    );
  }

  const allowlistVars = findTopLevelVariable(sourceFile, spec.allowlistConst);
  if (allowlistVars.length !== 1) {
    throw new Error(`Could not locate frozen top-level ${spec.allowlistConst} in ${helper.tsWrapper}.`);
  }
  if (allowlistVars[0].exported) {
    throw new Error(`Trust-boundary policy violation: ${spec.allowlistConst} must remain module-private (not exported).`);
  }
  const allowlistEntries = readFrozenAllowlistAst(allowlistVars[0].decl, spec.allowlistConst);

  assertCleanRoomDeployerRequiresSha256Ast(sourceFile, spec.name);

  if (spec.forbidCallerConfigOverride) {
    const className = spec.className ?? 'PinchHelper';
    for (const forbidden of ['pinchWithConfig', 'getPreparedCleanRoomConfig']) {
      if (findClassMethod(sourceFile, className, forbidden)) {
        throw new Error(
          `Trust-boundary policy violation: ${className}.${forbidden}() must not be exposed on the production module.`
        );
      }
    }
  }

  if (spec.requireSdkCheckBeforeDeploy) {
    assertSdkCheckBeforeCleanRoomDeployAst(sourceFile, {
      ...spec,
      className: spec.className ?? (spec.name === 'DevGenPinch' ? 'PinchHelper' : 'InspectHelper'),
      executionMethod: spec.executionMethod ?? (spec.name === 'DevGenPinch' ? 'pinch' : 'dumpHierarchyWithConfig'),
      sdkProbeMethod: spec.sdkProbeMethod ?? (spec.name === 'DevGenPinch' ? 'probeCleanRoomSdk' : 'isCleanRoomSdkSupported'),
    });
  }

  if (spec.cleanRoomWrapper) {
    const cleanWrapperPath = path.join(rootDir, spec.cleanRoomWrapper);
    if (!fs.existsSync(cleanWrapperPath)) {
      throw new Error(`Missing clean-room wrapper file for ${spec.name}: ${spec.cleanRoomWrapper}`);
    }
    const cleanSource = fs.readFileSync(cleanWrapperPath, 'utf8');
    const cleanFile = parseTsSource(spec.cleanRoomWrapper, cleanSource);
    const cleanVars = findTopLevelVariable(cleanFile, spec.cleanRoomConst);
    if (cleanVars.length !== 1 || !cleanVars[0].exported) {
      throw new Error(`Could not locate exported ${spec.cleanRoomConst} in ${spec.cleanRoomWrapper}.`);
    }
  }

  if (spec.requirePinchErrorPropagation) {
    const enginePath = path.join(rootDir, 'src', 'touch', 'touch-engine.ts');
    if (!fs.existsSync(enginePath)) {
      throw new Error(`Missing src/touch/touch-engine.ts for ${spec.name} error propagation verification.`);
    }
    const engineSource = fs.readFileSync(enginePath, 'utf8');
    assertPinchErrorPropagationAst(parseTsSource('src/touch/touch-engine.ts', engineSource));
  }

  if (helper.activeTarget === 'legacyEmbedded') {
    if (allowlistEntries.length !== 0) {
      throw new Error(
        `Helper target mismatch for ${spec.name}: activeTarget is "legacyEmbedded" but ${spec.allowlistConst} is non-empty.`
      );
    }
    if (spec.preparedAllowlistConst) {
      const preparedVars = findTopLevelVariable(sourceFile, spec.preparedAllowlistConst);
      if (preparedVars.length !== 1) {
        throw new Error(`Could not locate frozen ${spec.preparedAllowlistConst} in ${helper.tsWrapper}.`);
      }
      if (preparedVars[0].exported) {
        throw new Error(
          `Trust-boundary policy violation: ${spec.preparedAllowlistConst} must remain module-private (not exported).`
        );
      }
      const preparedEntries = readFrozenAllowlistAst(preparedVars[0].decl, spec.preparedAllowlistConst);
      const expectedCleanSha = helper.cleanRoom?.sha256;
      if (!expectedCleanSha || !/^[0-9a-f]{64}$/.test(expectedCleanSha)) {
        throw new Error(`Manifest cleanRoom.sha256 is missing or invalid for ${spec.name} prepared allowlist.`);
      }
      if (helper.legacyEmbedded?.sha256 && preparedEntries.includes(helper.legacyEmbedded.sha256)) {
        throw new Error(
          `Prepared allowlist mismatch for ${spec.name}: ${spec.preparedAllowlistConst} must never contain the legacyEmbedded SHA-256.`
        );
      }
      if (preparedEntries.length !== 1 || preparedEntries[0] !== expectedCleanSha) {
        throw new Error(
          `Prepared allowlist mismatch for ${spec.name}: ${spec.preparedAllowlistConst} must contain exactly [${expectedCleanSha}], got [${preparedEntries.join(', ')}].`
        );
      }
    }
    return { activeTarget: 'legacyEmbedded', allowlistEmpty: true };
  }
  if (helper.activeTarget === 'cleanRoom') {
    const expectedCleanSha = helper.cleanRoom?.sha256;
    if (!expectedCleanSha || !/^[0-9a-f]{64}$/.test(expectedCleanSha)) {
      throw new Error(`Manifest cleanRoom.sha256 is missing or invalid for active ${spec.name} cleanRoom target.`);
    }
    if (helper.legacyEmbedded?.sha256 && allowlistEntries.includes(helper.legacyEmbedded.sha256)) {
      throw new Error(
        `Helper target mismatch for ${spec.name}: ${spec.allowlistConst} must never contain the legacyEmbedded SHA-256.`
      );
    }
    if (allowlistEntries.length !== 1 || allowlistEntries[0] !== expectedCleanSha) {
      throw new Error(
        `Helper target mismatch for ${spec.name}: ${spec.allowlistConst} must contain exactly [${expectedCleanSha}], got [${allowlistEntries.join(', ')}].`
      );
    }
    return { activeTarget: 'cleanRoom', allowlistEmpty: false, allowlistCount: allowlistEntries.length };
  }
  throw new Error(`Unsupported manifest activeTarget for ${spec.name}: ${JSON.stringify(helper.activeTarget)}`);
}

/**
 * Verifies manifest-to-wrapper consistency and static security policy for DevGenSlice using the
 * TypeScript AST (without applying the 32 KiB smaller-helper cap):
 * - Manifest `activeTarget` is `cleanRoom` with a valid 64-char hex `cleanRoom.sha256`.
 * - Module-private `SLICE_DEX_SHA256` matches `manifest.helpers.DevGenSlice.cleanRoom.sha256`.
 * - Module-private `SLICE_REMOTE_DEX_PATH` derives from `/data/local/tmp/devgen-lite-slice-cleanroom-`
 *   plus `SLICE_DEX_SHA256.slice(0, 12)` and `.dex`.
 * - `src/touch/clean-room-slice-dex.ts` exports `CLEAN_ROOM_SLICE_DEX_BASE64`.
 * - `getOrCreateSliceDeployer()` hashes `CLEAN_ROOM_SLICE_DEX_BASE64` with SHA-256 and throws
 *   `DexDeploymentError('DEX_INTEGRITY_FAILED', ...)` strictly before constructing `DexDeployer`
 *   with `remotePath: SLICE_REMOTE_DEX_PATH`, `base64: CLEAN_ROOM_SLICE_DEX_BASE64`, and
 *   literal `requireSha256: true`.
 * - `SliceHelper.captureContactSheet()` calls `getOrCreateSliceDeployer()` and
 *   `deployer.ensureDeployed()` strictly before running `app_process`, with no bypass `chmod` or
 *   unverified `legacyDeployer` fallback.
 * - `src/touch/dex-deployer.ts` enforces `chmod 444` on both single-command and chunked upload paths.
 */
export function verifySliceHelperConsistency(rootDir, manifest) {
  const helper = manifest.helpers?.DevGenSlice;
  if (!helper) {
    throw new Error('dex-manifest.json is missing helpers.DevGenSlice.');
  }
  if (helper.activeTarget !== 'cleanRoom') {
    throw new Error(
      `Helper target mismatch for DevGenSlice: expected activeTarget "cleanRoom", got ${JSON.stringify(helper.activeTarget)}.`
    );
  }
  const expectedSha = helper.cleanRoom?.sha256;
  if (!expectedSha || !/^[0-9a-f]{64}$/.test(expectedSha)) {
    throw new Error('Manifest cleanRoom.sha256 is missing or invalid for DevGenSlice.');
  }

  const cleanWrapperRel = helper.cleanRoom?.tsWrapper ?? 'src/touch/clean-room-slice-dex.ts';
  const cleanConstName = helper.cleanRoom?.base64Constant ?? 'CLEAN_ROOM_SLICE_DEX_BASE64';
  const cleanWrapperPath = path.join(rootDir, cleanWrapperRel);
  if (!fs.existsSync(cleanWrapperPath)) {
    throw new Error(`Missing clean-room wrapper file for DevGenSlice: ${cleanWrapperRel}`);
  }
  const cleanFile = parseTsSource(cleanWrapperRel, fs.readFileSync(cleanWrapperPath, 'utf8'));
  const cleanVars = findTopLevelVariable(cleanFile, cleanConstName);
  if (cleanVars.length !== 1 || !cleanVars[0].exported) {
    throw new Error(`Could not locate exported ${cleanConstName} in ${cleanWrapperRel}.`);
  }

  const sliceHelperRel = 'src/vision/slice-helper.ts';
  const sliceHelperPath = path.join(rootDir, sliceHelperRel);
  if (!fs.existsSync(sliceHelperPath)) {
    throw new Error(`Missing helper wrapper for DevGenSlice: ${sliceHelperRel}`);
  }
  const sourceFile = parseTsSource(sliceHelperRel, fs.readFileSync(sliceHelperPath, 'utf8'));

  const shaVars = findTopLevelVariable(sourceFile, 'SLICE_DEX_SHA256');
  if (shaVars.length !== 1) {
    throw new Error('Could not locate top-level SLICE_DEX_SHA256 in src/vision/slice-helper.ts.');
  }
  if (shaVars[0].exported) {
    throw new Error('Trust-boundary policy violation: SLICE_DEX_SHA256 must remain module-private (not exported).');
  }
  const pinnedSha = readStringLiteralNode(shaVars[0].decl.initializer, 'SLICE_DEX_SHA256');
  if (pinnedSha !== expectedSha) {
    throw new Error(
      `Helper target mismatch for DevGenSlice: SLICE_DEX_SHA256 is "${pinnedSha}" but manifest cleanRoom.sha256 is "${expectedSha}".`
    );
  }

  const pathVars = findTopLevelVariable(sourceFile, 'SLICE_REMOTE_DEX_PATH');
  if (pathVars.length !== 1) {
    throw new Error('Could not locate top-level SLICE_REMOTE_DEX_PATH in src/vision/slice-helper.ts.');
  }
  if (pathVars[0].exported) {
    throw new Error('Trust-boundary policy violation: SLICE_REMOTE_DEX_PATH must remain module-private (not exported).');
  }
  const pathInit = pathVars[0].decl.initializer;
  const isExpectedRemoteTemplate =
    pathInit &&
    ts.isTemplateExpression(pathInit) &&
    pathInit.head.text === '/data/local/tmp/devgen-lite-slice-cleanroom-' &&
    pathInit.templateSpans.length === 1 &&
    pathInit.templateSpans[0].literal.text === '.dex' &&
    (() => {
      const expr = pathInit.templateSpans[0].expression;
      return (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === 'SLICE_DEX_SHA256' &&
        expr.expression.name.text === 'slice' &&
        expr.arguments.length === 2 &&
        ts.isNumericLiteral(expr.arguments[0]) &&
        expr.arguments[0].text === '0' &&
        ts.isNumericLiteral(expr.arguments[1]) &&
        expr.arguments[1].text === '12'
      );
    })();
  if (!isExpectedRemoteTemplate) {
    throw new Error(
      'Helper target mismatch for DevGenSlice: SLICE_REMOTE_DEX_PATH must be `/data/local/tmp/devgen-lite-slice-cleanroom-${SLICE_DEX_SHA256.slice(0, 12)}.dex`.'
    );
  }

  const { fn: deployerFn, newDeployer } = assertCleanRoomDeployerRequiresSha256Ast(
    sourceFile,
    'DevGenSlice',
    'getOrCreateSliceDeployer',
    { remotePath: 'SLICE_REMOTE_DEX_PATH', base64: cleanConstName }
  );

  // Verify in-memory SHA-256 check throws DexDeploymentError('DEX_INTEGRITY_FAILED', ...) before new DexDeployer(...)
  const sha256HashCalls = collectAstDescendants(
    deployerFn.body,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'createHash' &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === 'sha256'
  );
  const digestCompareIfs = collectAstDescendants(deployerFn.body, (node) => {
    if (!ts.isIfStatement(node) || !ts.isBinaryExpression(node.expression)) return false;
    if (node.expression.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return false;
    const leftText = node.expression.left.getText(sourceFile);
    const rightText = node.expression.right.getText(sourceFile);
    const comparesToPinned = leftText === 'SLICE_DEX_SHA256' || rightText === 'SLICE_DEX_SHA256';
    if (!comparesToPinned) return false;
    return collectAstDescendants(
      node.thenStatement,
      (inner) =>
        ts.isThrowStatement(inner) &&
        inner.expression !== undefined &&
        ts.isNewExpression(inner.expression) &&
        ts.isIdentifier(inner.expression.expression) &&
        inner.expression.expression.text === 'DexDeploymentError' &&
        (inner.expression.arguments?.length ?? 0) >= 1 &&
        ts.isStringLiteral(inner.expression.arguments[0]) &&
        inner.expression.arguments[0].text === 'DEX_INTEGRITY_FAILED'
    ).length === 1;
  });
  const base64Refs = collectAstDescendants(
    deployerFn.body,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Buffer' &&
      node.expression.name.text === 'from' &&
      node.arguments.length === 2 &&
      ts.isIdentifier(node.arguments[0]) &&
      node.arguments[0].text === cleanConstName &&
      ts.isStringLiteral(node.arguments[1]) &&
      node.arguments[1].text === 'base64'
  );
  if (
    sha256HashCalls.length !== 1 ||
    base64Refs.length !== 1 ||
    digestCompareIfs.length !== 1 ||
    !(
      base64Refs[0].end < sha256HashCalls[0].pos &&
      sha256HashCalls[0].end < digestCompareIfs[0].pos &&
      digestCompareIfs[0].end <= newDeployer.pos
    )
  ) {
    throw new Error(
      'Helper policy violation: getOrCreateSliceDeployer() must verify SHA-256 of CLEAN_ROOM_SLICE_DEX_BASE64 against SLICE_DEX_SHA256 and throw DexDeploymentError("DEX_INTEGRITY_FAILED", ...) strictly before constructing DexDeployer.'
    );
  }

  // Verify no unverified legacy fallback exists in slice-helper.ts
  const legacyRefs = collectAstDescendants(
    sourceFile,
    (node) => ts.isIdentifier(node) && /^(?:legacyDeployer|DEVGEN_LITE_SLICE_DEX_BASE64)$/.test(node.text)
  );
  if (legacyRefs.length > 0) {
    throw new Error('Helper policy violation: DevGenSlice must not include an unverified legacy fallback deployer or payload.');
  }

  // Verify captureContactSheet deploys via getOrCreateSliceDeployer() + ensureDeployed() strictly before app_process
  const captureMethod = findClassMethod(sourceFile, 'SliceHelper', 'captureContactSheet');
  if (!captureMethod || !captureMethod.body) {
    throw new Error('Helper policy violation: could not locate SliceHelper.captureContactSheet().');
  }
  const getDeployerCalls = collectAstDescendants(
    captureMethod.body,
    (node) => ts.isCallExpression(node) && unwrapCallTargetName(node) === 'getOrCreateSliceDeployer'
  );
  const ensureDeployedCalls = collectAstDescendants(
    captureMethod.body,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'deployer' &&
      node.expression.name.text === 'ensureDeployed'
  );
  const appProcessRefs = collectAstDescendants(
    captureMethod.body,
    (node) =>
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) &&
      node.text.includes('devgen.DevGenSlice')
  );
  if (
    getDeployerCalls.length !== 1 ||
    ensureDeployedCalls.length !== 1 ||
    appProcessRefs.length < 1 ||
    !(getDeployerCalls[0].end < ensureDeployedCalls[0].pos && ensureDeployedCalls[0].end < appProcessRefs[0].pos)
  ) {
    throw new Error(
      'Helper policy violation: SliceHelper.captureContactSheet() must call getOrCreateSliceDeployer() and deployer.ensureDeployed() strictly before invoking devgen.DevGenSlice.'
    );
  }

  // Verify slice-helper.ts does not bypass DexDeployer with direct chmod or base64 -d writes
  const allStrings = collectAstDescendants(
    sourceFile,
    (node) =>
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
  );
  if (allStrings.some((node) => /\bchmod\b|\bbase64\s+-d\b/.test(node.text))) {
    throw new Error('Helper policy violation: src/vision/slice-helper.ts must deploy solely through DexDeployer (no direct chmod or base64 -d).');
  }

  // Verify DexDeployer itself enforces chmod 444 on both single-command and chunked upload paths (AST literals only)
  const deployerPath = path.join(rootDir, 'src', 'touch', 'dex-deployer.ts');
  let chmod444Verified = false;
  if (fs.existsSync(deployerPath)) {
    const deployerFile = parseTsSource('src/touch/dex-deployer.ts', fs.readFileSync(deployerPath, 'utf8'));
    const runDeploymentMethod = findClassMethod(deployerFile, 'DexDeployer', 'runDeployment');
    if (!runDeploymentMethod || !runDeploymentMethod.body) {
      throw new Error('Helper policy violation: could not locate DexDeployer.runDeployment().');
    }
    const chmodMatches = [];
    for (const node of collectAstDescendants(
      runDeploymentMethod.body,
      (n) =>
        ts.isStringLiteral(n) ||
        ts.isNoSubstitutionTemplateLiteral(n) ||
        ts.isTemplateHead(n) ||
        ts.isTemplateMiddle(n) ||
        ts.isTemplateTail(n)
    )) {
      for (const m of node.text.matchAll(/\bchmod\s+([0-9a-zA-Z+=-]+)/g)) {
        chmodMatches.push(`chmod ${m[1]}`);
      }
    }
    if (chmodMatches.length < 2 || chmodMatches.some((match) => match !== 'chmod 444')) {
      throw new Error(
        `Helper policy violation: DexDeployer.runDeployment() must enforce "chmod 444" on all upload paths (found: ${chmodMatches.join(', ') || 'none'}).`
      );
    }
    chmod444Verified = true;
  }

  return { activeTarget: 'cleanRoom', chmod444Verified };
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  verifyEmbeddedDexManifest();
}
