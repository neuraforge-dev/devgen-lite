import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
        activeConst: 'ACTIVE_INSPECT_TARGET',
        allowlistConst: 'TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST',
        cleanRoomWrapper: 'src/touch/clean-room-inspect-dex.ts',
        cleanRoomConst: 'CLEAN_ROOM_INSPECT_DEX_BASE64',
        requireSdkCheckBeforeDeploy: true,
      },
      {
        name: 'DevGenPinch',
        activeConst: 'ACTIVE_PINCH_TARGET',
        allowlistConst: 'TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST',
        preparedAllowlistConst: 'PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST',
        cleanRoomWrapper: 'src/touch/clean-room-pinch-dex.ts',
        cleanRoomConst: 'CLEAN_ROOM_PINCH_DEX_BASE64',
        requireSdkCheckBeforeDeploy: true,
        requirePinchErrorPropagation: true,
      },
    ]) {
      const helperConsistency = verifyHelperTargetConsistency(rootDir, manifest, helperSpec);
      console.log(
        `Helper target consistency verified: ${helperSpec.name} activeTarget=${helperConsistency.activeTarget} (allowlistEmpty=${helperConsistency.allowlistEmpty})`
      );
    }
  }

  return results;
}

/**
 * Verifies manifest-to-wrapper consistency for DevGenInspect and DevGenPinch:
 * - Active target constant matches manifest `activeTarget`.
 * - Frozen allowlist is empty while `legacyEmbedded`, or pinned to the exact single cleanRoom SHA-256
 *   (and never matches the legacyEmbedded digest) when `cleanRoom`.
 * - Clean-room deployer enforces `requireSha256: true`.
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
  const activeRegex = new RegExp(`const\\s+${spec.activeConst}(?:\\s*:[^=]+)?\\s*=\\s*'([^']+)'`);
  const allowlistRegex = new RegExp(
    `const\\s+${spec.allowlistConst}(?:\\s*:[^=]+)?\\s*=\\s*Object\\.freeze\\(\\s*\\[([^\\]]*)\\]\\s*\\)`
  );
  const activeMatch = activeRegex.exec(source);
  if (!activeMatch) {
    throw new Error(`Could not locate ${spec.activeConst} in ${helper.tsWrapper}.`);
  }
  if (activeMatch[1] !== helper.activeTarget) {
    throw new Error(
      `Helper target mismatch for ${spec.name}: ${spec.activeConst} is "${activeMatch[1]}" but manifest activeTarget is "${helper.activeTarget}".`
    );
  }
  const allowlistMatch = allowlistRegex.exec(source);
  if (!allowlistMatch) {
    throw new Error(`Could not locate frozen ${spec.allowlistConst} in ${helper.tsWrapper}.`);
  }
  const allowlistEntries = parseFrozenAllowlist(allowlistMatch[1]);
  if (!/requireSha256:\s*true/.test(source)) {
    throw new Error(`Helper ${spec.name} must enforce requireSha256: true on clean-room deployments.`);
  }
  if (spec.requireSdkCheckBeforeDeploy) {
    const sdkListIdx = source.indexOf('CLEAN_ROOM_SUPPORTED_SDK_LEVELS');
    const sdkProbeIdx = source.indexOf('getSdkVersion(');
    const deployIdx = source.indexOf('activeDeployer.ensureDeployed(');
    if (sdkListIdx < 0 || sdkProbeIdx < 0 || deployIdx < 0 || sdkProbeIdx > deployIdx) {
      throw new Error(
        `Support-boundary policy violation: ${spec.name} must enforce CLEAN_ROOM_SUPPORTED_SDK_LEVELS via getSdkVersion strictly before activeDeployer.ensureDeployed.`
      );
    }
  }
  if (spec.cleanRoomWrapper) {
    const cleanWrapperPath = path.join(rootDir, spec.cleanRoomWrapper);
    if (!fs.existsSync(cleanWrapperPath)) {
      throw new Error(`Missing clean-room wrapper file for ${spec.name}: ${spec.cleanRoomWrapper}`);
    }
    const cleanSource = fs.readFileSync(cleanWrapperPath, 'utf8');
    if (!new RegExp(`export\\s+const\\s+${spec.cleanRoomConst}\\s*=`).test(cleanSource)) {
      throw new Error(`Could not locate ${spec.cleanRoomConst} in ${spec.cleanRoomWrapper}.`);
    }
  }
  if (spec.requirePinchErrorPropagation) {
    const enginePath = path.join(rootDir, 'src', 'touch', 'touch-engine.ts');
    if (!fs.existsSync(enginePath)) {
      throw new Error(`Missing src/touch/touch-engine.ts for ${spec.name} error propagation verification.`);
    }
    const engineSource = fs.readFileSync(enginePath, 'utf8');
    const pinchCatchMatch =
      /PinchHelper\.pinch\([\s\S]*?catch\s*\(\s*err\s*\)\s*\{([\s\S]*?)\n\s{4}\}/.exec(engineSource);
    if (
      !pinchCatchMatch ||
      !/err\s+instanceof\s+DexDeploymentError/.test(pinchCatchMatch[1]) ||
      !/err\s+instanceof\s+PinchHelperError/.test(pinchCatchMatch[1]) ||
      !/isAbortError\(\s*err\s*\)/.test(pinchCatchMatch[1])
    ) {
      throw new Error(
        `Fail-closed policy violation: TouchEngine.pinch must propagate DexDeploymentError, PinchHelperError, and abort errors without falling back to parallel swipe.`
      );
    }
  }
  if (helper.activeTarget === 'legacyEmbedded') {
    if (allowlistEntries.length !== 0) {
      throw new Error(
        `Helper target mismatch for ${spec.name}: activeTarget is "legacyEmbedded" but ${spec.allowlistConst} is non-empty.`
      );
    }
    if (spec.preparedAllowlistConst) {
      const preparedRegex = new RegExp(
        `const\\s+${spec.preparedAllowlistConst}(?:\\s*:[^=]+)?\\s*=\\s*Object\\.freeze\\(\\s*\\[([^\\]]*)\\]\\s*\\)`
      );
      const preparedMatch = preparedRegex.exec(source);
      if (!preparedMatch) {
        throw new Error(`Could not locate frozen ${spec.preparedAllowlistConst} in ${helper.tsWrapper}.`);
      }
      const preparedEntries = parseFrozenAllowlist(preparedMatch[1]);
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

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  verifyEmbeddedDexManifest();
}
