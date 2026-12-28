import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyCleanRoomManifest } from '../android-helpers/build.mjs';
import {
  verifyEmbeddedDexManifest,
  verifyHelperTargetConsistency,
  verifyProductionTargetConsistency,
  verifySliceHelperConsistency,
} from './verify-dex.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android-helpers', 'dex-manifest.json');

test('verifyCleanRoomManifest passes for matching sha256, byteSize, and dexVersion while status is promoted_android14_shell_v2_fail_closed', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const cleanRoom = manifest.helpers.DevGenClip.cleanRoom;
  assert.equal(cleanRoom.status, 'promoted_android14_shell_v2_fail_closed');

  const result = verifyCleanRoomManifest(
    {
      dexVersion: cleanRoom.dexVersion,
      byteSize: cleanRoom.byteSize,
      sha256: cleanRoom.sha256,
    },
    cleanRoom
  );
  assert.deepEqual(result, { checked: true });
});

test('verifyCleanRoomManifest fails on modified DEX sha256 while status is ci_reproducible_pending_device_validation', () => {
  const expected = {
    status: 'ci_reproducible_pending_device_validation',
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  };
  const modifiedSha = '0'.repeat(64);
  assert.throws(
    () => verifyCleanRoomManifest({ dexVersion: '038', byteSize: 8556, sha256: modifiedSha }, expected),
    /DEX manifest mismatch/
  );
});

test('verifyCleanRoomManifest fails on incorrect byteSize while status is ci_reproducible_pending_device_validation', () => {
  const expected = {
    status: 'ci_reproducible_pending_device_validation',
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  };
  assert.throws(
    () => verifyCleanRoomManifest({ dexVersion: '038', byteSize: 8557, sha256: expected.sha256 }, expected),
    /DEX manifest mismatch/
  );
});

test('verifyCleanRoomManifest fails on dexVersion mismatch and malformed expected values', () => {
  const expected = {
    status: 'ci_reproducible_pending_device_validation',
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  };
  assert.throws(
    () => verifyCleanRoomManifest({ dexVersion: '039', byteSize: 8556, sha256: expected.sha256 }, expected),
    /DEX manifest version mismatch/
  );
  assert.throws(
    () => verifyCleanRoomManifest(
      { dexVersion: '038', byteSize: 8556, sha256: expected.sha256 },
      { status: 'ci_reproducible_pending_device_validation', sha256: 'not-a-sha', byteSize: 8556 }
    ),
    /Invalid clean-room DEX manifest values/
  );
  assert.throws(
    () => verifyCleanRoomManifest(
      { dexVersion: '038', byteSize: 8556, sha256: expected.sha256 },
      { status: 'ci_reproducible_pending_device_validation', sha256: expected.sha256, byteSize: 0 }
    ),
    /Invalid clean-room DEX manifest values/
  );
});

test('verifyCleanRoomManifest skips only when expected sha256 or byteSize is absent', () => {
  const build = {
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  };
  assert.deepEqual(
    verifyCleanRoomManifest(build, { status: 'pending_ci_reproducibility_build' }),
    { checked: false, reason: 'missing_expected_manifest_values' }
  );
  assert.deepEqual(
    verifyCleanRoomManifest(build, { status: 'pending', sha256: build.sha256 }),
    { checked: false, reason: 'missing_expected_manifest_values' }
  );
});

test('verifyEmbeddedDexManifest validates legacy helpers, promoted cleanRoom DEX 038, and production target consistency', () => {
  const results = verifyEmbeddedDexManifest();
  const byKey = new Map(results.map((entry) => [`${entry.name}:${entry.target}`, entry]));
  assert.deepEqual(byKey.get('DevGenClip:cleanRoom'), {
    name: 'DevGenClip',
    target: 'cleanRoom',
    status: 'verified',
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  });
  assert.deepEqual(byKey.get('DevGenInspect:cleanRoom'), {
    name: 'DevGenInspect',
    target: 'cleanRoom',
    status: 'verified',
    dexVersion: '038',
    byteSize: 12232,
    sha256: '5d4325000935f3cb9349ddb735b48a8aa42d49263e5539e4a6e47ec2d02c2195',
  });
  assert.deepEqual(byKey.get('DevGenPinch:cleanRoom'), {
    name: 'DevGenPinch',
    target: 'cleanRoom',
    status: 'verified',
    dexVersion: '038',
    byteSize: 7396,
    sha256: '54536cf5f1655c0319bb068f7744d7477bc524e11e01b306194c10f89c5fae00',
  });

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  // Independently verify retained legacyEmbedded DevGenInspect payload (used for non-API-34 fallback and rollback)
  const inspectHelperSrc = fs.readFileSync(path.join(ROOT, 'src', 'touch', 'inspect-helper.ts'), 'utf8');
  const legacyInspectB64Match = /const\s+DEVGEN_LITE_INSPECT_DEX_BASE64\s*=\s*\r?\n?\s*'([^']+)'/.exec(inspectHelperSrc);
  assert.ok(legacyInspectB64Match, 'DEVGEN_LITE_INSPECT_DEX_BASE64 must remain embedded for legacy fallback and rollback');
  const legacyInspectBytes = Buffer.from(legacyInspectB64Match[1], 'base64');
  const legacyInspectSha = crypto.createHash('sha256').update(legacyInspectBytes).digest('hex');
  assert.equal(legacyInspectBytes.subarray(4, 7).toString('ascii'), '035');
  assert.equal(legacyInspectBytes.length, 5832);
  assert.equal(legacyInspectSha, 'a79147b2a7a71a95951d09f1950af429fdb7ee4041d2b31b89bded80a2886453');
  assert.notEqual(byKey.get('DevGenInspect:cleanRoom').sha256, legacyInspectSha);
  assert.equal(manifest.helpers.DevGenClip.activeTarget, 'cleanRoom');
  assert.equal(manifest.helpers.DevGenClip.cleanRoom.tsWrapper, 'src/touch/clean-room-clip-dex.ts');
  assert.equal(manifest.helpers.DevGenClip.cleanRoom.base64Constant, 'CLEAN_ROOM_CLIP_DEX_BASE64');
  assert.equal(manifest.helpers.DevGenInspect.activeTarget, 'cleanRoom');
  assert.equal(manifest.helpers.DevGenInspect.cleanRoom.status, 'promoted_android14_api34');
  assert.equal(manifest.helpers.DevGenInspect.cleanRoom.tsWrapper, 'src/touch/clean-room-inspect-dex.ts');
  assert.equal(manifest.helpers.DevGenInspect.cleanRoom.base64Constant, 'CLEAN_ROOM_INSPECT_DEX_BASE64');
  const inspectAllowlistMatch =
    /const\s+TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST(?:\s*:[^=]+)?\s*=\s*Object\.freeze\(\s*\[([^\]]*)\]\s*\)/.exec(
      inspectHelperSrc
    );
  assert.ok(inspectAllowlistMatch, 'TRUSTED_CLEAN_ROOM_INSPECT_ALLOWLIST must remain frozen');
  const inspectAllowlistEntries = inspectAllowlistMatch[1]
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter((s) => s.length > 0);
  assert.deepEqual(inspectAllowlistEntries, [manifest.helpers.DevGenInspect.cleanRoom.sha256]);
  assert.equal(manifest.helpers.DevGenInspect.legacyEmbedded.status, 'pinned_legacy_no_source');
  assert.equal(manifest.helpers.DevGenInspect.legacyEmbedded.sourceAvailable, false);
  assert.equal(manifest.helpers.DevGenInspect.legacyEmbedded.usesHiddenApiExemptions, true);
  // Independently verify retained legacyEmbedded DevGenPinch payload (used for non-API-34 fallback and rollback)
  const pinchHelperSrc = fs.readFileSync(path.join(ROOT, 'src', 'touch', 'pinch-helper.ts'), 'utf8');
  const legacyPinchB64Match = /const\s+DEVGEN_LITE_PINCH_DEX_BASE64\s*=\s*\r?\n?\s*'([^']+)'/.exec(pinchHelperSrc);
  assert.ok(legacyPinchB64Match, 'DEVGEN_LITE_PINCH_DEX_BASE64 must remain embedded for legacy fallback and rollback');
  const legacyPinchBytes = Buffer.from(legacyPinchB64Match[1], 'base64');
  const legacyPinchSha = crypto.createHash('sha256').update(legacyPinchBytes).digest('hex');
  assert.equal(legacyPinchBytes.subarray(4, 7).toString('ascii'), '035');
  assert.equal(legacyPinchBytes.length, 4268);
  assert.equal(legacyPinchSha, 'ecef011d7a31be8c27326b043163b0ab1707eb93cea9b5e34c3710a8f9650a3a');
  assert.equal(manifest.helpers.DevGenPinch.activeTarget, 'cleanRoom');
  assert.equal(manifest.helpers.DevGenPinch.cleanRoom.status, 'promoted_android14_api34');
  assert.equal(manifest.helpers.DevGenPinch.cleanRoom.tsWrapper, 'src/touch/clean-room-pinch-dex.ts');
  assert.equal(manifest.helpers.DevGenPinch.cleanRoom.base64Constant, 'CLEAN_ROOM_PINCH_DEX_BASE64');
  const pinchAllowlistMatch =
    /const\s+TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST(?:\s*:[^=]+)?\s*=\s*Object\.freeze\(\s*\[([^\]]*)\]\s*\)/.exec(
      pinchHelperSrc
    );
  assert.ok(pinchAllowlistMatch, 'TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST must remain frozen');
  const pinchAllowlistEntries = pinchAllowlistMatch[1]
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter((s) => s.length > 0);
  assert.deepEqual(pinchAllowlistEntries, [manifest.helpers.DevGenPinch.cleanRoom.sha256]);
  assert.notEqual(byKey.get('DevGenPinch:cleanRoom').sha256, legacyPinchSha);
  assert.equal(manifest.helpers.DevGenPinch.legacyEmbedded.status, 'pinned_legacy_no_source');
  assert.equal(manifest.helpers.DevGenPinch.legacyEmbedded.sourceAvailable, false);
  assert.equal(manifest.helpers.DevGenPinch.legacyEmbedded.usesHiddenApiExemptions, false);
});

test('verifyEmbeddedDexManifest skips unavailable pinned_legacy_no_source payload and rejects tampered payload', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-verify-dex-'));
  try {
    const fakeDex = Buffer.from('dex\n035\0sample-payload', 'ascii');
    const fakeSha = crypto.createHash('sha256').update(fakeDex).digest('hex');
    const manifestPath = path.join(tempRoot, 'dex-manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        helpers: {
          MissingLegacy: {
            tsWrapper: 'src/touch/missing-helper.ts',
            base64Constant: 'DEVGEN_LITE_MISSING_DEX_BASE64',
            activeTarget: 'legacyEmbedded',
            legacyEmbedded: {
              status: 'pinned_legacy_no_source',
              dexVersion: '035',
              byteSize: fakeDex.length,
              sha256: fakeSha,
            },
          },
        },
      }),
      'utf8'
    );

    const skipped = verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false });
    assert.deepEqual(skipped, [{ name: 'MissingLegacy', target: 'legacyEmbedded', status: 'skipped_unavailable' }]);

    const wrapperPath = path.join(tempRoot, 'src', 'touch', 'missing-helper.ts');
    fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
    const tamperedB64 = Buffer.from('dex\n035\0tamper-payload', 'ascii').toString('base64');
    fs.writeFileSync(wrapperPath, `const DEVGEN_LITE_MISSING_DEX_BASE64 = '${tamperedB64}';\n`, 'utf8');

    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /DEX manifest mismatch for MissingLegacy/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('verifyEmbeddedDexManifest rejects missing, corrupted, non-canonical, wrong-version, and legacy-identical clean-room payloads', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-verify-clean-'));
  try {
    const legacyBuf = Buffer.from('dex\n035\0legacy-bytes', 'ascii');
    const legacySha = crypto.createHash('sha256').update(legacyBuf).digest('hex');
    const cleanBuf = Buffer.from('dex\n038\0clean-bytes!', 'ascii');
    const cleanSha = crypto.createHash('sha256').update(cleanBuf).digest('hex');

    const touchDir = path.join(tempRoot, 'src', 'touch');
    fs.mkdirSync(touchDir, { recursive: true });
    fs.writeFileSync(
      path.join(touchDir, 'clipboard-helper.ts'),
      `const DEVGEN_LITE_CLIP_DEX_BASE64 = '${legacyBuf.toString('base64')}';\n`,
      'utf8'
    );
    const manifestPath = path.join(tempRoot, 'dex-manifest.json');
    const writeManifest = (cleanExpected = { dexVersion: '038', byteSize: cleanBuf.length, sha256: cleanSha }) => {
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          helpers: {
            DevGenClip: {
              tsWrapper: 'src/touch/clipboard-helper.ts',
              base64Constant: 'DEVGEN_LITE_CLIP_DEX_BASE64',
              activeTarget: 'legacyEmbedded',
              legacyEmbedded: { dexVersion: '035', byteSize: legacyBuf.length, sha256: legacySha },
              cleanRoom: {
                status: 'ci_reproducible_pending_device_validation',
                tsWrapper: 'src/touch/clean-room-clip-dex.ts',
                base64Constant: 'CLEAN_ROOM_CLIP_DEX_BASE64',
                ...cleanExpected,
              },
            },
          },
        }),
        'utf8'
      );
    };
    const cleanFile = path.join(touchDir, 'clean-room-clip-dex.ts');

    // Missing clean-room file fails closed
    writeManifest();
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /Missing wrapper file for DevGenClip \(cleanRoom\)/
    );

    // Missing constant fails
    fs.writeFileSync(cleanFile, 'export const OTHER = "x";\n', 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /Could not locate CLEAN_ROOM_CLIP_DEX_BASE64/
    );

    // Non-canonical Base64 fails
    fs.writeFileSync(cleanFile, `export const CLEAN_ROOM_CLIP_DEX_BASE64 = 'bad b64!';\n`, 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /Invalid or non-canonical Base64/
    );

    // Invalid magic / wrong version fails
    const badMagic = Buffer.from('notdex00\0body', 'ascii').toString('base64');
    fs.writeFileSync(cleanFile, `export const CLEAN_ROOM_CLIP_DEX_BASE64 = '${badMagic}';\n`, 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /Invalid DEX magic/
    );

    // Truncated / altered payload fails
    const truncated = cleanBuf.subarray(0, cleanBuf.length - 1).toString('base64');
    fs.writeFileSync(cleanFile, `export const CLEAN_ROOM_CLIP_DEX_BASE64 = '${truncated}';\n`, 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /DEX manifest mismatch for DevGenClip \(cleanRoom\)/
    );

    // Clean-room payload identical to legacy fails
    writeManifest({ dexVersion: '035', byteSize: legacyBuf.length, sha256: legacySha });
    fs.writeFileSync(cleanFile, `export const CLEAN_ROOM_CLIP_DEX_BASE64 = '${legacyBuf.toString('base64')}';\n`, 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /must not equal the legacyEmbedded payload/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('verifyProductionTargetConsistency rejects drift between manifest activeTarget and production config', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-verify-target-'));
  try {
    const touchDir = path.join(tempRoot, 'src', 'touch');
    fs.mkdirSync(touchDir, { recursive: true });
    const wrapperFile = path.join(touchDir, 'clipboard-helper.ts');
    const makeManifest = (activeTarget) => ({
      helpers: { DevGenClip: { tsWrapper: 'src/touch/clipboard-helper.ts', activeTarget } },
    });

    // legacyEmbedded with empty allowlist + legacyDeployer passes
    fs.writeFileSync(
      wrapperFile,
      `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([]);\nclass ClipboardHelper { static async setClipboard() { await ensureDeployerSafe(legacyDeployer, b, s); } }\n`,
      'utf8'
    );
    assert.deepEqual(verifyProductionTargetConsistency(tempRoot, makeManifest('legacyEmbedded')), {
      activeTarget: 'legacyEmbedded',
      allowlistEmpty: true,
    });

    // activeTarget=cleanRoom with empty allowlist fails
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, makeManifest('cleanRoom')),
      /activeTarget is "cleanRoom" but TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST is empty/
    );

    // activeTarget=legacyEmbedded with non-empty allowlist fails
    fs.writeFileSync(
      wrapperFile,
      `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze(['${'a'.repeat(64)}']);\nclass ClipboardHelper { static async setClipboard() { await ensureDeployerSafe(legacyDeployer, b, s); } }\n`,
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, makeManifest('legacyEmbedded')),
      /activeTarget is "legacyEmbedded" but TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST is non-empty/
    );

    // activeTarget=legacyEmbedded without legacyDeployer fails
    fs.writeFileSync(
      wrapperFile,
      `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([]);\nclass ClipboardHelper { static async setClipboard() { return false; } }\n`,
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, makeManifest('legacyEmbedded')),
      /does not use legacyDeployer/
    );

    // ACTIVE_CLIP_TARGET drifting from manifest activeTarget fails
    fs.writeFileSync(
      wrapperFile,
      `const ACTIVE_CLIP_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'cleanRoom';\nconst TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([]);\nclass ClipboardHelper { static async setClipboard() { await ensureDeployerSafe(legacyDeployer, b, s); } }\n`,
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, makeManifest('legacyEmbedded')),
      /ACTIVE_CLIP_TARGET is "cleanRoom" but manifest activeTarget is "legacyEmbedded"/
    );

    // Clean-room strict policy checks
    const cleanSha = 'b'.repeat(64);
    const legacySha = 'c'.repeat(64);
    const cleanManifest = (activeTarget = 'cleanRoom') => ({
      helpers: {
        DevGenClip: {
          tsWrapper: 'src/touch/clipboard-helper.ts',
          activeTarget,
          legacyEmbedded: { sha256: legacySha },
          cleanRoom: { sha256: cleanSha },
        },
      },
    });
    const deviceDir = path.join(tempRoot, 'src', 'device');
    fs.mkdirSync(deviceDir, { recursive: true });
    const engineFile = path.join(touchDir, 'touch-engine.ts');
    const bridgeFile = path.join(deviceDir, 'adb-bridge.ts');
    const validEngine = [
      'const cleanRoomTargetActive = ClipboardHelper.isCleanRoomTargetActive();',
      'try {',
      '  setOk = await ClipboardHelper.setClipboardWithStdin();',
      '} catch (err) {',
      "  if (err.code === 'UNSUPPORTED_API_LEVEL') { const d = { reason: 'UNSUPPORTED_API_LEVEL' }; throw new TextInputError('CLIPBOARD_HELPER_FAILED', err.message); }",
      "  if (err.message === SHELL_V2_UNAVAILABLE_MESSAGE) { const d = { reason: 'SHELL_V2_UNAVAILABLE' }; throw new TextInputError('CLIPBOARD_HELPER_FAILED', err.message); }",
      '      }',
      '      if (setOk) {}',
    ].join('\n');
    const validBridge =
      'export const CLEAN_ROOM_SUPPORTED_SDK_LEVELS: readonly number[] = Object.freeze([34]);\n' +
      'if (!hasShellV2) { throw new Error(SHELL_V2_UNAVAILABLE_MESSAGE); }\n';
    const writeCleanWrapper = (entries, setBody, clearBody) => {
      const defaultSetBody = 'await assertSupportedCleanRoomSdk(bridge, serial, options); await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);';
      const defaultClearBody = 'await assertSupportedCleanRoomSdk(bridge, serial, options); await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);';
      fs.writeFileSync(
        wrapperFile,
        `const ACTIVE_CLIP_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'cleanRoom';\n` +
        `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([${entries}]);\n` +
        `async function setClipboardWithStdinWithAllowlist() { ${setBody ?? defaultSetBody} }\n` +
        `async function clearClipboardDetailWithAllowlist() { ${clearBody ?? defaultClearBody} }\n` +
        `class ClipboardHelper { static async setClipboard() { await ensureDeployerSafe(legacyDeployer, b, s); } }\n`,
        'utf8'
      );
    };
    fs.writeFileSync(engineFile, validEngine, 'utf8');
    fs.writeFileSync(bridgeFile, validBridge, 'utf8');

    // Valid promoted cleanRoom config passes
    writeCleanWrapper(`'${cleanSha}'`);
    assert.deepEqual(verifyProductionTargetConsistency(tempRoot, cleanManifest()), {
      activeTarget: 'cleanRoom',
      allowlistEmpty: false,
      allowlistCount: 1,
    });

    // Wrong allowlist hash fails
    writeCleanWrapper(`'${'d'.repeat(64)}'`);
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /must contain exactly/
    );

    // Extra allowlist hash fails
    writeCleanWrapper(`'${cleanSha}', '${'d'.repeat(64)}'`);
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /must contain exactly/
    );

    // Legacy hash in clean-room allowlist fails
    writeCleanWrapper(`'${legacySha}'`);
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /must never contain the legacyEmbedded SHA-256/
    );

    // Non-hex / wildcard entry fails
    writeCleanWrapper(`'*'`);
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /Invalid TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST entry/
    );

    // Malformed empty allowlist entries fail closed
    for (const malformed of [',', ',,', `'${cleanSha}',,`, `'${cleanSha}', , '${cleanSha}'`, `, '${cleanSha}'`]) {
      writeCleanWrapper(malformed);
      assert.throws(
        () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
        /malformed empty entry/,
        `expected malformed allowlist [${malformed}] to be rejected`
      );
    }

    // Single trailing comma after valid SHA-256 passes
    writeCleanWrapper(`'${cleanSha}',`);
    assert.deepEqual(verifyProductionTargetConsistency(tempRoot, cleanManifest()), {
      activeTarget: 'cleanRoom',
      allowlistEmpty: false,
      allowlistCount: 1,
    });

    // Widened or missing API-level boundary fails
    fs.writeFileSync(
      bridgeFile,
      validBridge.replace('[34]', '[33, 34]'),
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /CLEAN_ROOM_SUPPORTED_SDK_LEVELS/
    );
    fs.writeFileSync(bridgeFile, validBridge, 'utf8');

    // SDK check placed AFTER DEX deployment in SET path fails
    writeCleanWrapper(
      `'${cleanSha}'`,
      'await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions); await assertSupportedCleanRoomSdk(bridge, serial, options);'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /setClipboardWithStdinWithAllowlist\(\) must enforce assertSupportedCleanRoomSdk strictly before ensureDeployerSafe/
    );

    // Missing API-level check in CLEAR path fails
    writeCleanWrapper(
      `'${cleanSha}'`,
      undefined,
      'await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /clearClipboardDetailWithAllowlist\(\) must enforce assertSupportedCleanRoomSdk strictly before ensureDeployerSafe/
    );

    // API-level check placed AFTER DEX deployment in CLEAR path fails
    writeCleanWrapper(
      `'${cleanSha}'`,
      undefined,
      'await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions); await assertSupportedCleanRoomSdk(bridge, serial, options);'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /clearClipboardDetailWithAllowlist\(\) must enforce assertSupportedCleanRoomSdk strictly before ensureDeployerSafe/
    );
    writeCleanWrapper(`'${cleanSha}'`);

    // Missing UNSUPPORTED_API_LEVEL handling in TouchEngine fails
    fs.writeFileSync(
      engineFile,
      validEngine.replace("err.code === 'UNSUPPORTED_API_LEVEL'", "false"),
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /UNSUPPORTED_API_LEVEL/
    );

    // Missing isCleanRoomTargetActive routing fails
    writeCleanWrapper(`'${cleanSha}'`);
    fs.writeFileSync(engineFile, validEngine.replace('ClipboardHelper.isCleanRoomTargetActive()', 'true'), 'utf8');
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /isCleanRoomTargetActive/
    );

    // Silent legacy fallback inside clean-room catch fails
    fs.writeFileSync(
      engineFile,
      validEngine.replace(
        "if (err.message === SHELL_V2_UNAVAILABLE_MESSAGE)",
        "ClipboardHelper.setClipboard(b, t, s); if (err.message === SHELL_V2_UNAVAILABLE_MESSAGE)"
      ),
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /never silently fall back/
    );

    // Missing SHELL_V2_UNAVAILABLE throw in AdbBridge fails
    fs.writeFileSync(engineFile, validEngine, 'utf8');
    fs.writeFileSync(bridgeFile, 'if (!hasShellV2) { return { stdout: "", stderr: "", exitCode: 1 }; }\n', 'utf8');
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /SHELL_V2_UNAVAILABLE_MESSAGE/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('verifyHelperTargetConsistency enforces Inspect and Pinch AST trust-boundary, requireSha256, SDK ordering, and error-propagation invariants', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-verify-helper-'));
  try {
    const touchDir = path.join(tempRoot, 'src', 'touch');
    fs.mkdirSync(touchDir, { recursive: true });
    const wrapperFile = path.join(touchDir, 'pinch-helper.ts');
    const cleanWrapperFile = path.join(touchDir, 'clean-room-pinch-dex.ts');
    const engineFile = path.join(touchDir, 'touch-engine.ts');
    const legacySha = '1'.repeat(64);
    const cleanSha = '2'.repeat(64);
    const spec = {
      name: 'DevGenPinch',
      className: 'PinchHelper',
      executionMethod: 'pinch',
      sdkProbeMethod: 'probeCleanRoomSdk',
      activeConst: 'ACTIVE_PINCH_TARGET',
      allowlistConst: 'TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST',
      cleanRoomWrapper: 'src/touch/clean-room-pinch-dex.ts',
      cleanRoomConst: 'CLEAN_ROOM_PINCH_DEX_BASE64',
      requireSdkCheckBeforeDeploy: true,
      requireCleanRoomAllowlistBinding: true,
      forbidCallerConfigOverride: true,
    };
    const makeManifest = (activeTarget = 'legacyEmbedded', cleanShaVal = cleanSha) => ({
      helpers: {
        DevGenPinch: {
          tsWrapper: 'src/touch/pinch-helper.ts',
          activeTarget,
          legacyEmbedded: { sha256: legacySha },
          cleanRoom: { sha256: cleanShaVal },
        },
      },
    });
    const makeWrapperSource = ({
      activeTarget = 'legacyEmbedded',
      allowlistEntries = [],
      exportAllowlist = false,
      preparedEntries = undefined,
      exportPrepared = false,
      deployerBody = `return new DexDeployer({ remotePath: validated.remotePath, base64: validated.base64, requireSha256: true });`,
      extraTopLevel = '',
      sdkProbeBody = `const sdkInt = await bridge.getSdkVersion(serial); return { supported: CLEAN_ROOM_SUPPORTED_SDK_LEVELS.includes(sdkInt) };`,
      cleanBranchBody = `const probe = await PinchHelper.probeCleanRoomSdk(bridge, serial); const validated = validateCleanRoomHelperArtifact({ artifact: getInternalCleanRoomCandidate(), allowlist: TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST }); activeDeployer = getOrCreateCleanRoomDeployer(validated);`,
      ensureCallBeforeIf = false,
      extraClassMember = '',
    } = {}) => {
      const allowlistMod = exportAllowlist ? 'export ' : '';
      const preparedLine =
        preparedEntries === undefined
          ? ''
          : `${exportPrepared ? 'export ' : ''}const PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST: readonly string[] = Object.freeze([${preparedEntries.map((e) => `'${e}'`).join(', ')}]);\n`;
      const ensureLine = `await activeDeployer.ensureDeployed(bridge, serial);\n`;
      const ifBlock = `if (ACTIVE_PINCH_TARGET === 'cleanRoom') { ${cleanBranchBody} }\n`;
      return (
        `const ACTIVE_PINCH_TARGET: 'legacyEmbedded' | 'cleanRoom' = '${activeTarget}';\n` +
        `${allowlistMod}const TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST: readonly string[] = Object.freeze([${allowlistEntries.map((e) => `'${e}'`).join(', ')}]);\n` +
        preparedLine +
        extraTopLevel +
        `function getOrCreateCleanRoomDeployer(validated: any) { ${deployerBody} }\n` +
        `export class PinchHelper {\n` +
        `  private static async probeCleanRoomSdk(bridge: any, serial: string) { ${sdkProbeBody} }\n` +
        `  static async pinch(bridge: any, serial: string) {\n` +
        `    let activeDeployer: any;\n` +
        (ensureCallBeforeIf ? ensureLine + ifBlock : ifBlock + ensureLine) +
        `  }\n` +
        extraClassMember +
        `}\n`
      );
    };

    fs.writeFileSync(cleanWrapperFile, `export const CLEAN_ROOM_PINCH_DEX_BASE64 = '';\n`, 'utf8');

    // Valid inactive legacyEmbedded fixture passes
    fs.writeFileSync(wrapperFile, makeWrapperSource({ activeTarget: 'legacyEmbedded' }), 'utf8');
    assert.deepEqual(verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), spec), {
      activeTarget: 'legacyEmbedded',
      allowlistEmpty: true,
    });

    // Reject non-empty allowlist while legacyEmbedded
    fs.writeFileSync(wrapperFile, makeWrapperSource({ activeTarget: 'legacyEmbedded', allowlistEntries: [cleanSha] }), 'utf8');
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), spec),
      /non-empty/
    );

    // Reject exported TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST
    fs.writeFileSync(wrapperFile, makeWrapperSource({ activeTarget: 'legacyEmbedded', exportAllowlist: true }), 'utf8');
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), spec),
      /must remain module-private/
    );

    // Reject requireSha256: true only in a comment or unrelated function (AST negative fixtures)
    for (const [label, opts] of [
      ['omitted requireSha256', { deployerBody: `return new DexDeployer({ remotePath: validated.remotePath, base64: validated.base64 });` }],
      ['requireSha256: false', { deployerBody: `return new DexDeployer({ remotePath: validated.remotePath, base64: validated.base64, requireSha256: false });` }],
      ['requireSha256: true in comment only', { deployerBody: `/* requireSha256: true */ return new DexDeployer({ remotePath: validated.remotePath, base64: validated.base64 });` }],
      ['requireSha256: true in unrelated function only', {
        deployerBody: `return new DexDeployer({ remotePath: validated.remotePath, base64: validated.base64 });`,
        extraTopLevel: `function decoy() { return { requireSha256: true }; }\n`,
      }],
    ]) {
      fs.writeFileSync(wrapperFile, makeWrapperSource(opts), 'utf8');
      assert.throws(
        () => verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), spec),
        /requireSha256: true/,
        `expected ${label} to fail`
      );
    }

    // Reject active target drift
    fs.writeFileSync(wrapperFile, makeWrapperSource({ activeTarget: 'cleanRoom', allowlistEntries: [cleanSha] }), 'utf8');
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), spec),
      /target mismatch/
    );

    // Reject legacy digest in cleanRoom allowlist
    fs.writeFileSync(wrapperFile, makeWrapperSource({ activeTarget: 'cleanRoom', allowlistEntries: [legacySha] }), 'utf8');
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('cleanRoom'), spec),
      /legacyEmbedded SHA-256/
    );

    // Accept valid pinned cleanRoom fixture
    fs.writeFileSync(wrapperFile, makeWrapperSource({ activeTarget: 'cleanRoom', allowlistEntries: [cleanSha] }), 'utf8');
    assert.deepEqual(verifyHelperTargetConsistency(tempRoot, makeManifest('cleanRoom'), spec), {
      activeTarget: 'cleanRoom',
      allowlistEmpty: false,
      allowlistCount: 1,
    });

    // Reject SDK check moved to unrelated function, placed after validation/deployer, or placed after ensureDeployed
    fs.writeFileSync(
      wrapperFile,
      makeWrapperSource({
        activeTarget: 'cleanRoom',
        allowlistEntries: [cleanSha],
        sdkProbeBody: `return { supported: true };`,
        extraTopLevel: `async function unrelatedSdkCheck(bridge: any) { return CLEAN_ROOM_SUPPORTED_SDK_LEVELS.includes(await bridge.getSdkVersion('x')); }\n`,
      }),
      'utf8'
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('cleanRoom'), spec),
      /must call getSdkVersion\(\) and check CLEAN_ROOM_SUPPORTED_SDK_LEVELS\.includes/
    );

    fs.writeFileSync(
      wrapperFile,
      makeWrapperSource({
        activeTarget: 'cleanRoom',
        allowlistEntries: [cleanSha],
        cleanBranchBody: `const validated = validateCleanRoomHelperArtifact({ artifact: getInternalCleanRoomCandidate(), allowlist: TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST }); activeDeployer = getOrCreateCleanRoomDeployer(validated); await PinchHelper.probeCleanRoomSdk(bridge, serial);`,
      }),
      'utf8'
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('cleanRoom'), spec),
      /strictly before validateCleanRoomHelperArtifact/
    );

    fs.writeFileSync(
      wrapperFile,
      makeWrapperSource({
        activeTarget: 'cleanRoom',
        allowlistEntries: [cleanSha],
        ensureCallBeforeIf: true,
      }),
      'utf8'
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('cleanRoom'), spec),
      /strictly after the cleanRoom SDK compatibility branch/
    );

    // Reject caller-supplied allowlist or artifact in validateCleanRoomHelperArtifact()
    fs.writeFileSync(
      wrapperFile,
      makeWrapperSource({
        activeTarget: 'cleanRoom',
        allowlistEntries: [cleanSha],
        cleanBranchBody: `const probe = await PinchHelper.probeCleanRoomSdk(bridge, serial); const validated = validateCleanRoomHelperArtifact({ artifact: getInternalCleanRoomCandidate(), allowlist: callerAllowlist }); activeDeployer = getOrCreateCleanRoomDeployer(validated);`,
      }),
      'utf8'
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('cleanRoom'), spec),
      /strictly to module-private TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST/
    );

    fs.writeFileSync(
      wrapperFile,
      makeWrapperSource({
        activeTarget: 'cleanRoom',
        allowlistEntries: [cleanSha],
        cleanBranchBody: `const probe = await PinchHelper.probeCleanRoomSdk(bridge, serial); const validated = validateCleanRoomHelperArtifact({ artifact: callerArtifact, allowlist: TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST }); activeDeployer = getOrCreateCleanRoomDeployer(validated);`,
      }),
      'utf8'
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('cleanRoom'), spec),
      /strictly from getInternalCleanRoomCandidate/
    );

    // Reject reintroduced pinchWithConfig or getPreparedCleanRoomConfig methods
    for (const method of ['pinchWithConfig', 'getPreparedCleanRoomConfig']) {
      fs.writeFileSync(
        wrapperFile,
        makeWrapperSource({ extraClassMember: `  static ${method}() {}\n` }),
        'utf8'
      );
      assert.throws(
        () => verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), spec),
        new RegExp(`PinchHelper\\.${method}\\(\\) must not be exposed`)
      );
    }

    // Enforce private preparedAllowlistConst while legacyEmbedded
    const preparedSpec = { ...spec, preparedAllowlistConst: 'PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST' };
    fs.writeFileSync(wrapperFile, makeWrapperSource({ preparedEntries: [cleanSha] }), 'utf8');
    assert.deepEqual(verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), preparedSpec), {
      activeTarget: 'legacyEmbedded',
      allowlistEmpty: true,
    });
    for (const [label, opts, pattern] of [
      ['missing prepared allowlist', { preparedEntries: undefined }, /PREPARED_CLEAN_ROOM_PINCH_ALLOWLIST/],
      ['exported prepared allowlist', { preparedEntries: [cleanSha], exportPrepared: true }, /must remain module-private/],
      ['wrong prepared hash', { preparedEntries: ['9'.repeat(64)] }, /must contain exactly/],
      ['legacy hash in prepared allowlist', { preparedEntries: [legacySha] }, /legacyEmbedded SHA-256/],
      ['extra hash in prepared allowlist', { preparedEntries: [cleanSha, '9'.repeat(64)] }, /must contain exactly/],
    ]) {
      fs.writeFileSync(wrapperFile, makeWrapperSource(opts), 'utf8');
      assert.throws(
        () => verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), preparedSpec),
        pattern,
        `expected ${label} to fail`
      );
    }

    // Enforce TouchEngine.pinch error propagation (no swallowing catch block)
    const errPropSpec = { ...spec, requirePinchErrorPropagation: true };
    fs.writeFileSync(wrapperFile, makeWrapperSource(), 'utf8');
    fs.writeFileSync(
      engineFile,
      `export class TouchEngine {\n` +
      `  async pinch() {\n` +
      `    const dispatchedViaDualPointer = await PinchHelper.pinch(this.bridge);\n` +
      `    if (!dispatchedViaDualPointer) { await this.bridge.executeShell('s', 'input swipe'); }\n` +
      `  }\n` +
      `}\n`,
      'utf8'
    );
    assert.deepEqual(verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), errPropSpec), {
      activeTarget: 'legacyEmbedded',
      allowlistEmpty: true,
    });
    // Swallowing catch block setting dispatchedViaDualPointer = false fails
    fs.writeFileSync(
      engineFile,
      `export class TouchEngine {\n` +
      `  async pinch() {\n` +
      `    let dispatchedViaDualPointer = false;\n` +
      `    try { dispatchedViaDualPointer = await PinchHelper.pinch(this.bridge); } catch (err) { dispatchedViaDualPointer = false; }\n` +
      `    if (!dispatchedViaDualPointer) { await this.bridge.executeShell('s', 'input swipe'); }\n` +
      `  }\n` +
      `}\n`,
      'utf8'
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), errPropSpec),
      /must not catch and swallow PinchHelper\.pinch\(\) errors/
    );
    // Catch block invoking fallback executeShell fails
    fs.writeFileSync(
      engineFile,
      `export class TouchEngine {\n` +
      `  async pinch() {\n` +
      `    try { return await PinchHelper.pinch(this.bridge); } catch (err) { await this.bridge.executeShell('s', 'input swipe'); throw err; }\n` +
      `  }\n` +
      `}\n`,
      'utf8'
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, makeManifest('legacyEmbedded'), errPropSpec),
      /must not catch and swallow PinchHelper\.pinch\(\) errors/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('DevGenPinch active cleanRoom config and exact rollback diff pass AST verification in isolation while partial flips fail closed', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-pinch-rehearse-'));
  try {
    const touchDir = path.join(tempRoot, 'src', 'touch');
    fs.mkdirSync(touchDir, { recursive: true });
    const rawPinch = fs.readFileSync(path.join(ROOT, 'src', 'touch', 'pinch-helper.ts'), 'utf8');
    const rawCleanDex = fs.readFileSync(path.join(ROOT, 'src', 'touch', 'clean-room-pinch-dex.ts'), 'utf8');
    const rawEngine = fs.readFileSync(path.join(ROOT, 'src', 'touch', 'touch-engine.ts'), 'utf8');
    const baseManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const cleanSha = baseManifest.helpers.DevGenPinch.cleanRoom.sha256;
    const spec = {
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
    };

    const activeCleanLine = `const ACTIVE_PINCH_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'cleanRoom';`;
    const allowlistPinnedBlock = `const TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST: readonly string[] = Object.freeze([\n  '${cleanSha}',\n]);`;
    assert.ok(rawPinch.includes(activeCleanLine), 'expected active ACTIVE_PINCH_TARGET declaration');
    assert.ok(rawPinch.includes(allowlistPinnedBlock), 'expected pinned TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST declaration');

    fs.writeFileSync(path.join(touchDir, 'clean-room-pinch-dex.ts'), rawCleanDex, 'utf8');
    fs.writeFileSync(path.join(touchDir, 'touch-engine.ts'), rawEngine, 'utf8');

    const writeScenario = (useCleanTarget, usePinnedAllowlist, useCleanManifest) => {
      let patched = rawPinch;
      if (!useCleanTarget) {
        patched = patched.replace(
          activeCleanLine,
          `const ACTIVE_PINCH_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'legacyEmbedded';`
        );
      }
      if (!usePinnedAllowlist) {
        patched = patched.replace(
          allowlistPinnedBlock,
          `const TRUSTED_CLEAN_ROOM_PINCH_ALLOWLIST: readonly string[] = Object.freeze([]);`
        );
      }
      fs.writeFileSync(path.join(touchDir, 'pinch-helper.ts'), patched, 'utf8');
      const manifestCopy = structuredClone(baseManifest);
      if (!useCleanManifest) {
        manifestCopy.helpers.DevGenPinch.activeTarget = 'legacyEmbedded';
        manifestCopy.helpers.DevGenPinch.cleanRoom.status = 'ci_reproducible_device_verified_inactive';
      }
      return manifestCopy;
    };

    // Unmodified active cleanRoom copy passes AST verification
    assert.deepEqual(
      verifyHelperTargetConsistency(tempRoot, writeScenario(true, true, true), spec),
      { activeTarget: 'cleanRoom', allowlistEmpty: false, allowlistCount: 1 }
    );

    // Exact minimal rollback to legacyEmbedded passes AST verification
    assert.deepEqual(
      verifyHelperTargetConsistency(tempRoot, writeScenario(false, false, false), spec),
      { activeTarget: 'legacyEmbedded', allowlistEmpty: true }
    );

    // Partial flips all fail closed
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, writeScenario(true, false, true), spec),
      /must contain exactly/
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, writeScenario(false, true, false), spec),
      /non-empty/
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, writeScenario(true, true, false), spec),
      /target mismatch/
    );
    assert.throws(
      () => verifyHelperTargetConsistency(tempRoot, writeScenario(false, false, true), spec),
      /target mismatch/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('DevGenPinch.java and DevGenInspect.java satisfy static hardening invariants', () => {
  const pinchJava = fs.readFileSync(path.join(ROOT, 'android-helpers', 'src', 'devgen', 'DevGenPinch.java'), 'utf8');
  assert.match(pinchJava, /DEVGEN_PINCH_ERR:INJECT_REJECTED/);
  assert.match(pinchJava, /Boolean\.TRUE\.equals\(injected\)/);
  assert.match(pinchJava, /INJECT_MODE_WAIT_FOR_FINISH\s*=\s*2;/);
  assert.match(pinchJava, /MAX_STEPS\s*=\s*600;/);
  assert.match(pinchJava, /public static void main\(String\[\] args\)\s*\{\s*int code = run\(args\);\s*System\.exit\(code\);\s*\}/);
  assert.doesNotMatch(pinchJava, /if\s*\(\s*code\s*!=\s*0\s*\)\s*\{\s*System\.exit\(code\);/);
  assert.match(pinchJava, /long gestureStart = SystemClock\.uptimeMillis\(\);/);
  assert.match(pinchJava, /long targetTime = gestureStart \+ \(durationMs \* \(long\) step\) \/ \(long\) steps;/);
  assert.match(pinchJava, /long remaining = targetTime - now;/);
  assert.match(pinchJava, /if \(remaining > 0L\)\s*\{\s*SystemClock\.sleep\(remaining\);/);
  assert.match(pinchJava, /boolean reachedDeadline = elapsed >= durationMs;/);
  assert.match(pinchJava, /Math\.min\(1\.0f, \(float\) elapsed \/ \(float\) durationMs\)/);
  assert.match(pinchJava, /if \(reachedDeadline\)\s*\{\s*break;\s*\}/);
  assert.match(pinchJava, /throw new InjectionRejectedException\(\)/);
  assert.match(pinchJava, /catch \(InjectionRejectedException rejected\)\s*\{\s*emit\(ERR_INJECT_REJECTED\);\s*return 6;/);
  assert.doesNotMatch(pinchJava, /dalvik\.system\.VMRuntime|setHiddenApiExemptions/);
  assert.match(pinchJava, /MotionEvent\.ACTION_CANCEL/);
  assert.match(pinchJava, /if \(activePointerCount <= 0\)\s*\{\s*return;\s*\}/);
  assert.match(pinchJava, /catch \(Throwable ignored\)/);
  assert.match(pinchJava, /lastAcceptedCoords1/);
  assert.match(pinchJava, /lastAcceptedCoords2/);
  assert.match(pinchJava, /finally\s*\{\s*event\.recycle\(\);\s*\}/);

  // Verify ordering: activePointerCount updates occur AFTER injectMotion returns for each lifecycle stage
  const downCallIdx = pinchJava.indexOf('MotionEvent.ACTION_DOWN, 1, props1, coords1);');
  const downCountIdx = pinchJava.indexOf('activePointerCount = 1;', downCallIdx);
  const pDownCallIdx = pinchJava.indexOf('pointerDownAction, 2, props2, coords2);');
  const pDownCountIdx = pinchJava.indexOf('activePointerCount = 2;', pDownCallIdx);
  const pUpCallIdx = pinchJava.indexOf('pointerUpAction, 2, props2, coords2);');
  const pUpCountIdx = pinchJava.indexOf('activePointerCount = 1;', pUpCallIdx);
  const upCallIdx = pinchJava.indexOf('MotionEvent.ACTION_UP, 1, props1, coords1);');
  const upCountIdx = pinchJava.indexOf('activePointerCount = 0;', upCallIdx);
  assert.ok(downCallIdx > 0 && downCountIdx > downCallIdx);
  assert.ok(pDownCallIdx > downCountIdx && pDownCountIdx > pDownCallIdx);
  assert.ok(pUpCallIdx > pDownCountIdx && pUpCountIdx > pUpCallIdx);
  assert.ok(upCallIdx > pUpCountIdx && upCountIdx > upCallIdx);

  // Verify dispatchPinch catch block invokes attemptCancel, rethrows rejected, and never emits DEVGEN_PINCH_OK
  const catchCancelMatch = /catch \(InjectionRejectedException rejected\) \{([\s\S]*?)\n\s{8}\}/.exec(pinchJava.slice(upCountIdx));
  assert.ok(catchCancelMatch);
  assert.match(catchCancelMatch[1], /attemptCancel\(/);
  assert.match(catchCancelMatch[1], /throw rejected;/);
  assert.doesNotMatch(catchCancelMatch[1], /TOKEN_OK|DEVGEN_PINCH_OK/);

  const inspectJava = fs.readFileSync(path.join(ROOT, 'android-helpers', 'src', 'devgen', 'DevGenInspect.java'), 'utf8');
  assert.doesNotMatch(inspectJava, /new String\[\]\s*\{\s*"L"\s*\}/);
  assert.match(inspectJava, /"Landroid\/app\/UiAutomation;"/);
  assert.match(inspectJava, /"Landroid\/app\/UiAutomationConnection;"/);
  assert.match(inspectJava, /"Landroid\/app\/IUiAutomationConnection;"/);
  assert.match(inspectJava, /Character\.isHighSurrogate/);
  assert.match(inspectJava, /Character\.isLowSurrogate/);
  assert.match(inspectJava, /Character\.toCodePoint/);
  assert.match(inspectJava, /isValidXmlCodePoint/);
  assert.match(inspectJava, /node\.isVisibleToUser\(\)/);
  assert.match(inspectJava, /"visible-to-user"/);
  assert.match(inspectJava, /getDefaultDisplayRotation/);
  assert.doesNotMatch(inspectJava, /<hierarchy rotation=\\"0\\">/);
  assert.match(inspectJava, /FLAG_RETRIEVE_INTERACTIVE_WINDOWS/);
  assert.match(inspectJava, /"getWindows"/);
  assert.match(inspectJava, /AccessibilityWindowInfo\.TYPE_APPLICATION/);
  assert.match(inspectJava, /recycleWindow\(window\)/);
  assert.match(inspectJava, /recycleNode\(/);

  // Verify exact narrow hidden-API exemption prefix list
  const prefixBlock = /String\[\]\s+prefixes\s*=\s*new String\[\]\s*\{([\s\S]*?)\};/.exec(inspectJava);
  assert.ok(prefixBlock);
  const prefixes = [...prefixBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(prefixes, [
    'Landroid/app/UiAutomation;',
    'Landroid/app/UiAutomation$',
    'Landroid/app/UiAutomationConnection;',
    'Landroid/app/IUiAutomationConnection;',
    'Landroid/app/IUiAutomationConnection$',
  ]);

  // Verify bounded post-connect root polling structure (20 attempts, 25 ms interval)
  assert.match(inspectJava, /private static final int ROOT_POLL_MAX_ATTEMPTS = 20;/);
  assert.match(inspectJava, /private static final long ROOT_POLL_INTERVAL_MS = 25L;/);
  const connectIdx = inspectJava.indexOf('connectMethod.invoke(uiAutomation);');
  const pollLoopStart = inspectJava.indexOf('for (int attempt = 0; attempt < ROOT_POLL_MAX_ATTEMPTS; attempt++)', connectIdx);
  const nullRootGuardIdx = inspectJava.indexOf('if (!(rootObj instanceof AccessibilityNodeInfo))', pollLoopStart);
  assert.ok(connectIdx > 0 && pollLoopStart > connectIdx && nullRootGuardIdx > pollLoopStart);
  const pollLoopBody = inspectJava.slice(pollLoopStart, nullRootGuardIdx);
  assert.match(pollLoopBody, /getRootMethod\.invoke\(uiAutomation\)/);
  assert.match(pollLoopBody, /if \(candidate instanceof AccessibilityNodeInfo\)\s*\{\s*rootObj = candidate;\s*break;\s*\}/);
  assert.match(pollLoopBody, /if \(attempt \+ 1 < ROOT_POLL_MAX_ATTEMPTS\)/);
  assert.match(pollLoopBody, /Thread\.sleep\(ROOT_POLL_INTERVAL_MS\);/);
  assert.match(
    pollLoopBody,
    /catch \(InterruptedException interrupted\)\s*\{\s*Thread\.currentThread\(\)\.interrupt\(\);\s*emitFailure\(interrupted\);\s*return 5;\s*\}/
  );

  // Verify null-root error token and exit 3 only follow loop exhaustion
  const afterLoop = inspectJava.slice(nullRootGuardIdx, inspectJava.indexOf('AccessibilityNodeInfo root = (AccessibilityNodeInfo) rootObj;', nullRootGuardIdx));
  assert.match(afterLoop, /emit\(ERR_ROOT_WINDOW_NULL\);\s*return 3;/);

  // Verify cleanup preserves disconnect(), quitSafely(), bounded join(), and interrupt flag
  const finallyIdx = inspectJava.indexOf('} finally {', nullRootGuardIdx);
  const finallyBlock = inspectJava.slice(finallyIdx, inspectJava.indexOf('private static void exemptHiddenApis', finallyIdx));
  assert.match(finallyBlock, /disconnectMethod\.invoke\(uiAutomation\)/);
  assert.match(finallyBlock, /handlerThread\.quitSafely\(\)/);
  assert.match(finallyBlock, /handlerThread\.join\(THREAD_JOIN_TIMEOUT_MS\)/);
  assert.match(finallyBlock, /catch \(InterruptedException interrupted\)\s*\{\s*Thread\.currentThread\(\)\.interrupt\(\);\s*\}/);
});

test('DevGenInspect post-connect root polling state-machine covers immediate hit, delayed hit, exhaustion, and interruption', () => {
  const ROOT_POLL_MAX_ATTEMPTS = 20;
  const ROOT_POLL_INTERVAL_MS = 25;

  const runPoll = ({ rootAtAttempt = null, interruptAtSleep = null }) => {
    let attempts = 0;
    const sleeps = [];
    let interrupted = false;
    let cleanedUp = false;
    let disconnected = false;
    let quitSafely = false;
    let joined = false;
    let emitted = '';
    let exitCode = 0;

    let rootObj = null;
    try {
      for (let attempt = 0; attempt < ROOT_POLL_MAX_ATTEMPTS; attempt++) {
        attempts++;
        const candidate = rootAtAttempt === attempts ? { node: true } : null;
        if (candidate !== null) {
          rootObj = candidate;
          break;
        }
        if (attempt + 1 < ROOT_POLL_MAX_ATTEMPTS) {
          sleeps.push(ROOT_POLL_INTERVAL_MS);
          if (interruptAtSleep === sleeps.length) {
            interrupted = true;
            emitted = 'DEVGEN_INSPECT_ERR:INVOKE_FAILED:InterruptedException';
            exitCode = 5;
            break;
          }
        }
      }
      if (!interrupted) {
        if (rootObj === null) {
          emitted = 'DEVGEN_INSPECT_ERR:ROOT_WINDOW_NULL';
          exitCode = 3;
        } else {
          emitted = '<hierarchy rotation="0">';
          exitCode = 0;
        }
      }
    } finally {
      disconnected = true;
      quitSafely = true;
      joined = true;
      cleanedUp = disconnected && quitSafely && joined;
    }

    return { attempts, sleeps, interrupted, emitted, exitCode, cleanedUp, disconnected, quitSafely, joined };
  };

  // Immediate success on attempt 1: no sleep
  const immediate = runPoll({ rootAtAttempt: 1 });
  assert.equal(immediate.exitCode, 0);
  assert.equal(immediate.attempts, 1);
  assert.deepEqual(immediate.sleeps, []);
  assert.equal(immediate.cleanedUp, true);

  // Delayed success on attempt 5: 4 sleeps of 25 ms
  const delayed = runPoll({ rootAtAttempt: 5 });
  assert.equal(delayed.exitCode, 0);
  assert.equal(delayed.attempts, 5);
  assert.deepEqual(delayed.sleeps, [25, 25, 25, 25]);
  assert.equal(delayed.cleanedUp, true);

  // Success on final 20th attempt: 19 sleeps of 25 ms
  const lastChance = runPoll({ rootAtAttempt: 20 });
  assert.equal(lastChance.exitCode, 0);
  assert.equal(lastChance.attempts, 20);
  assert.equal(lastChance.sleeps.length, 19);
  assert.ok(lastChance.sleeps.every((ms) => ms === 25));
  assert.equal(lastChance.cleanedUp, true);

  // Exhaustion: 20 attempts, 19 sleeps of 25 ms, deterministic error token and exit 3
  const exhausted = runPoll({ rootAtAttempt: null });
  assert.equal(exhausted.exitCode, 3);
  assert.equal(exhausted.emitted, 'DEVGEN_INSPECT_ERR:ROOT_WINDOW_NULL');
  assert.equal(exhausted.attempts, 20);
  assert.equal(exhausted.sleeps.length, 19);
  assert.equal(exhausted.cleanedUp, true);

  // Interruption during sleep: flag restored, non-zero exit 5, no false success, cleanup executed
  const interrupted = runPoll({ rootAtAttempt: 10, interruptAtSleep: 3 });
  assert.equal(interrupted.exitCode, 5);
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.emitted, 'DEVGEN_INSPECT_ERR:INVOKE_FAILED:InterruptedException');
  assert.equal(interrupted.attempts, 3);
  assert.equal(interrupted.sleeps.length, 3);
  assert.equal(interrupted.cleanedUp, true);
});

test('DevGenPinch lifecycle state-machine simulation covers cancellation on all rejection stages', () => {
  const ACTION_DOWN = 'ACTION_DOWN';
  const ACTION_POINTER_DOWN = 'ACTION_POINTER_DOWN';
  const ACTION_MOVE = 'ACTION_MOVE';
  const ACTION_POINTER_UP = 'ACTION_POINTER_UP';
  const ACTION_UP = 'ACTION_UP';
  const ACTION_CANCEL = 'ACTION_CANCEL';

  const runScenario = ({ rejectAtCall, rejectCancel = false, cancelThrows = false, steps = 2 }) => {
    const events = [];
    let recycled = 0;
    let obtained = 0;
    let callNum = 0;
    let emitted = '';
    let exitCode = 0;

    const coords1 = [{ x: 100, y: 200, pressure: 1, size: 1 }];
    const coords2 = [
      { x: 100, y: 200, pressure: 1, size: 1 },
      { x: 300, y: 200, pressure: 1, size: 1 },
    ];
    const last1 = [{ ...coords1[0] }];
    const last2 = [{ ...coords2[0] }, { ...coords2[1] }];
    const props1 = [{ id: 0 }];
    const props2 = [{ id: 0 }, { id: 1 }];
    let activePointerCount = 0;

    const injectMotion = (action, pointerCount, props, coords) => {
      obtained++;
      callNum++;
      const snapshot = coords.map((c) => ({ ...c }));
      events.push({ action, pointerCount, props: props.map((p) => p.id), coords: snapshot });
      try {
        if (action === ACTION_CANCEL) {
          if (cancelThrows) throw new Error('cancel binder error');
          if (rejectCancel) throw new Error('INJECT_REJECTED');
          return;
        }
        if (callNum === rejectAtCall) throw new Error('INJECT_REJECTED');
      } finally {
        recycled++;
      }
    };

    try {
      injectMotion(ACTION_DOWN, 1, props1, coords1);
      activePointerCount = 1;
      Object.assign(last1[0], coords1[0]);

      injectMotion(ACTION_POINTER_DOWN, 2, props2, coords2);
      activePointerCount = 2;
      Object.assign(last2[0], coords2[0]);
      Object.assign(last2[1], coords2[1]);

      for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        coords2[0].x = 100 + (50 - 100) * t;
        coords2[1].x = 300 + (350 - 300) * t;
        injectMotion(ACTION_MOVE, 2, props2, coords2);
        Object.assign(last2[0], coords2[0]);
        Object.assign(last2[1], coords2[1]);
      }

      coords2[0].x = 50;
      coords2[1].x = 350;
      injectMotion(ACTION_POINTER_UP, 2, props2, coords2);
      activePointerCount = 1;
      last1[0].x = 50;

      coords1[0].x = 50;
      injectMotion(ACTION_UP, 1, props1, coords1);
      activePointerCount = 0;
      emitted = 'DEVGEN_PINCH_OK';
      exitCode = 0;
    } catch {
      if (activePointerCount > 0) {
        try {
          if (activePointerCount === 1) {
            injectMotion(ACTION_CANCEL, 1, props1, last1);
          } else {
            injectMotion(ACTION_CANCEL, 2, props2, last2);
          }
        } catch {
          // Best-effort cleanup must not mask original rejection.
        }
      }
      emitted = 'DEVGEN_PINCH_ERR:INJECT_REJECTED';
      exitCode = 6;
    }
    return { events, emitted, exitCode, obtained, recycled };
  };

  // Success path unchanged: no ACTION_CANCEL, all events recycled
  const ok = runScenario({ rejectAtCall: null });
  assert.equal(ok.emitted, 'DEVGEN_PINCH_OK');
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.events.some((e) => e.action === ACTION_CANCEL), false);
  assert.equal(ok.obtained, ok.recycled);

  // 1. Initial ACTION_DOWN rejected: NO ACTION_CANCEL sent
  const rDown = runScenario({ rejectAtCall: 1 });
  assert.equal(rDown.emitted, 'DEVGEN_PINCH_ERR:INJECT_REJECTED');
  assert.equal(rDown.exitCode, 6);
  assert.equal(rDown.events.length, 1);
  assert.equal(rDown.events.some((e) => e.action === ACTION_CANCEL), false);
  assert.equal(rDown.obtained, rDown.recycled);

  // 2. ACTION_POINTER_DOWN rejected: ACTION_CANCEL with 1 pointer at start coords
  const rPDown = runScenario({ rejectAtCall: 2 });
  assert.equal(rPDown.emitted, 'DEVGEN_PINCH_ERR:INJECT_REJECTED');
  assert.equal(rPDown.exitCode, 6);
  assert.equal(rPDown.events.at(-1).action, ACTION_CANCEL);
  assert.equal(rPDown.events.at(-1).pointerCount, 1);
  assert.deepEqual(rPDown.events.at(-1).props, [0]);
  assert.equal(rPDown.events.at(-1).coords[0].x, 100);
  assert.equal(rPDown.obtained, rPDown.recycled);

  // 3. ACTION_MOVE step 2 rejected: ACTION_CANCEL with 2 pointers at step 1 accepted coords (not rejected step 2)
  const rMove = runScenario({ rejectAtCall: 4 });
  assert.equal(rMove.emitted, 'DEVGEN_PINCH_ERR:INJECT_REJECTED');
  assert.equal(rMove.exitCode, 6);
  assert.equal(rMove.events.at(-1).action, ACTION_CANCEL);
  assert.equal(rMove.events.at(-1).pointerCount, 2);
  assert.deepEqual(rMove.events.at(-1).props, [0, 1]);
  assert.equal(rMove.events.at(-1).coords[0].x, 75);
  assert.equal(rMove.events.at(-1).coords[1].x, 325);
  assert.equal(rMove.obtained, rMove.recycled);

  // 4. ACTION_POINTER_UP rejected: ACTION_CANCEL with 2 pointers at last accepted MOVE coords
  const rPUp = runScenario({ rejectAtCall: 5 });
  assert.equal(rPUp.emitted, 'DEVGEN_PINCH_ERR:INJECT_REJECTED');
  assert.equal(rPUp.exitCode, 6);
  assert.equal(rPUp.events.at(-1).action, ACTION_CANCEL);
  assert.equal(rPUp.events.at(-1).pointerCount, 2);
  assert.equal(rPUp.events.at(-1).coords[0].x, 50);
  assert.equal(rPUp.events.at(-1).coords[1].x, 350);
  assert.equal(rPUp.obtained, rPUp.recycled);

  // 5. Final ACTION_UP rejected: ACTION_CANCEL with 1 pointer at end coords
  const rUp = runScenario({ rejectAtCall: 6 });
  assert.equal(rUp.emitted, 'DEVGEN_PINCH_ERR:INJECT_REJECTED');
  assert.equal(rUp.exitCode, 6);
  assert.equal(rUp.events.at(-1).action, ACTION_CANCEL);
  assert.equal(rUp.events.at(-1).pointerCount, 1);
  assert.deepEqual(rUp.events.at(-1).props, [0]);
  assert.equal(rUp.events.at(-1).coords[0].x, 50);
  assert.equal(rUp.obtained, rUp.recycled);

  // 6. ACTION_CANCEL itself rejected or throwing: still emits INJECT_REJECTED, exit 6, all events recycled
  for (const opts of [{ rejectAtCall: 3, rejectCancel: true }, { rejectAtCall: 3, cancelThrows: true }]) {
    const rCancel = runScenario(opts);
    assert.equal(rCancel.emitted, 'DEVGEN_PINCH_ERR:INJECT_REJECTED');
    assert.equal(rCancel.exitCode, 6);
    assert.equal(rCancel.events.at(-1).action, ACTION_CANCEL);
    assert.equal(rCancel.events.at(-1).pointerCount, 2);
    assert.equal(rCancel.obtained, rCancel.recycled);
  }
});

test('DevGenPinch deadline-based pacing simulation handles fast/slow/very-slow IPC, boundary durations, and mid-loop rejection', () => {
  const STEP_INTERVAL_MS = 10;
  const MAX_STEPS = 600;

  const simulatePacing = ({ durationMs, ipcMs, rejectMoveIndex = null }) => {
    let clock = 10_000;
    const moves = [];
    const sleeps = [];
    let activePointerCount = 2;
    let lastAccepted = { x1: 100, y1: 200, x2: 300, y2: 200 };
    let canceled = null;
    let emitted = '';
    let exitCode = 0;

    const steps = Math.min(MAX_STEPS, Math.max(1, Math.floor(durationMs / STEP_INTERVAL_MS)));
    const gestureStart = clock;

    try {
      for (let step = 1; step <= steps; step++) {
        // Guard against unsafe integer precision drift (mirrors Java long arithmetic check)
        const scaled = BigInt(durationMs) * BigInt(step);
        assert.ok(scaled <= 9_223_372_036_854_775_807n, 'durationMs * step must fit in signed 64-bit long');
        const targetTime = gestureStart + Number(scaled / BigInt(steps));
        let now = clock;
        const remaining = targetTime - now;
        if (remaining > 0) {
          sleeps.push(remaining);
          clock += remaining;
          now = clock;
        }
        const elapsed = Math.max(0, now - gestureStart);
        const reachedDeadline = elapsed >= durationMs;
        const t = reachedDeadline || step === steps ? 1.0 : Math.min(1.0, elapsed / durationMs);
        assert.ok(t >= 0 && t <= 1, `interpolation t out of bounds: ${t}`);

        const coords = {
          x1: 100 + (50 - 100) * t,
          y1: 200,
          x2: 300 + (350 - 300) * t,
          y2: 200,
        };
        const moveIndex = moves.length + 1;
        clock += ipcMs;
        if (rejectMoveIndex === moveIndex) {
          throw new Error('INJECT_REJECTED');
        }
        moves.push({ step, eventTime: now - gestureStart, elapsed, t, coords });
        lastAccepted = coords;
        if (reachedDeadline) {
          break;
        }
      }
      activePointerCount = 0;
      emitted = 'DEVGEN_PINCH_OK';
      exitCode = 0;
    } catch {
      if (activePointerCount > 0) {
        canceled = { pointerCount: activePointerCount, coords: { ...lastAccepted } };
      }
      emitted = 'DEVGEN_PINCH_ERR:INJECT_REJECTED';
      exitCode = 6;
    }

    return { steps, moves, sleeps, totalElapsedMs: clock - gestureStart, canceled, emitted, exitCode };
  };

  // 1. Fast IPC (~2 ms) at 600 ms: full 60 steps, sleeps compensate to keep ~10 ms cadence
  const fast = simulatePacing({ durationMs: 600, ipcMs: 2 });
  assert.equal(fast.emitted, 'DEVGEN_PINCH_OK');
  assert.equal(fast.exitCode, 0);
  assert.equal(fast.steps, 60);
  assert.equal(fast.moves.length, 60);
  assert.ok(fast.totalElapsedMs >= 600 && fast.totalElapsedMs <= 610, `fast elapsed=${fast.totalElapsedMs}`);
  assert.equal(fast.moves.at(-1).t, 1.0);
  assert.deepEqual(fast.moves.at(-1).coords, { x1: 50, y1: 200, x2: 350, y2: 200 });
  assert.ok(fast.sleeps.some((s) => s === 8), 'fast IPC should sleep remaining ~8 ms per step');

  // 2. Slow IPC (~12 ms) at 600 ms: skips sleeps, scales t by elapsed time, terminates near 600 ms (not ~1260 ms)
  const slow = simulatePacing({ durationMs: 600, ipcMs: 12 });
  assert.equal(slow.emitted, 'DEVGEN_PINCH_OK');
  assert.equal(slow.moves.length < 60, true, 'slow IPC should stop at deadline without stale MOVE bursts');
  assert.ok(slow.totalElapsedMs >= 600 && slow.totalElapsedMs <= 640, `slow elapsed=${slow.totalElapsedMs}`);
  assert.equal(slow.moves.at(-1).t, 1.0);
  assert.deepEqual(slow.moves.at(-1).coords, { x1: 50, y1: 200, x2: 350, y2: 200 });
  for (let i = 1; i < slow.moves.length; i++) {
    assert.ok(slow.moves[i].t >= slow.moves[i - 1].t, 'interpolation t must be monotonically non-decreasing');
  }
  assert.equal(slow.sleeps.length, 1, 'slow IPC should sleep only before the first step deadline');

  // 3. Very slow IPC (~25 ms) at 600 ms: skips subsequent sleeps, bounds total time, delivers final endpoint once
  const verySlow = simulatePacing({ durationMs: 600, ipcMs: 25 });
  assert.equal(verySlow.emitted, 'DEVGEN_PINCH_OK');
  assert.ok(verySlow.moves.length <= 26, `expected <=26 moves under 25 ms IPC, got ${verySlow.moves.length}`);
  assert.ok(verySlow.totalElapsedMs >= 600 && verySlow.totalElapsedMs <= 665, `verySlow elapsed=${verySlow.totalElapsedMs}`);
  assert.equal(verySlow.moves.at(-1).t, 1.0);
  assert.equal(verySlow.moves.filter((m) => m.t === 1.0).length, 1, 'no stale duplicate endpoint MOVE burst');

  // 4. Boundary durations: 1 ms, 10 ms, 600 ms, 60,000 ms
  const d1 = simulatePacing({ durationMs: 1, ipcMs: 2 });
  assert.equal(d1.steps, 1);
  assert.equal(d1.moves.length, 1);
  assert.equal(d1.moves[0].t, 1.0);
  assert.equal(d1.emitted, 'DEVGEN_PINCH_OK');

  const d10 = simulatePacing({ durationMs: 10, ipcMs: 2 });
  assert.equal(d10.steps, 1);
  assert.equal(d10.moves.length, 1);
  assert.equal(d10.moves[0].t, 1.0);
  assert.equal(d10.emitted, 'DEVGEN_PINCH_OK');

  const dMax = simulatePacing({ durationMs: 60_000, ipcMs: 12 });
  assert.equal(dMax.steps, MAX_STEPS);
  assert.equal(dMax.moves.length, MAX_STEPS);
  assert.equal(dMax.moves.at(-1).t, 1.0);
  assert.ok(dMax.totalElapsedMs >= 60_000 && dMax.totalElapsedMs <= 60_050, `dMax elapsed=${dMax.totalElapsedMs}`);

  // 5. Mid-loop rejection triggers ACTION_CANCEL at last accepted coords and never emits DEVGEN_PINCH_OK
  const rejected = simulatePacing({ durationMs: 600, ipcMs: 12, rejectMoveIndex: 5 });
  assert.equal(rejected.emitted, 'DEVGEN_PINCH_ERR:INJECT_REJECTED');
  assert.equal(rejected.exitCode, 6);
  assert.ok(rejected.canceled !== null, 'ACTION_CANCEL must be sent on mid-loop rejection');
  assert.equal(rejected.canceled.pointerCount, 2);
  assert.deepEqual(rejected.canceled.coords, rejected.moves.at(-1).coords);
});

test('DevGenSlice manifest registration, clean-room DEX 038 integrity, and deterministic source invariants', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const slice = manifest.helpers.DevGenSlice;
  assert.ok(slice, 'dex-manifest.json must register DevGenSlice');
  assert.equal(slice.source, 'android-helpers/src/devgen/DevGenSlice.java');
  assert.equal(slice.tsWrapper, 'src/touch/clean-room-slice-dex.ts');
  assert.equal(slice.base64Constant, 'CLEAN_ROOM_SLICE_DEX_BASE64');
  assert.equal(slice.activeTarget, 'cleanRoom');
  assert.equal(slice.cleanRoom.dexVersion, '038');
  assert.equal(slice.cleanRoom.byteSize, 42072);
  assert.equal(slice.cleanRoom.sha256, '3d03654da1a84ad19dc8c40f244b9a8c5265f1894226ed129aceb4bd2e13d960');

  const verifyResults = verifyEmbeddedDexManifest();
  const sliceResult = verifyResults.find((r) => r.name === 'DevGenSlice' && r.target === 'cleanRoom');
  assert.deepEqual(sliceResult, {
    name: 'DevGenSlice',
    target: 'cleanRoom',
    status: 'verified',
    dexVersion: '038',
    byteSize: slice.cleanRoom.byteSize,
    sha256: slice.cleanRoom.sha256,
  });

  const buildMjs = fs.readFileSync(path.join(ROOT, 'android-helpers', 'build.mjs'), 'utf8');
  assert.match(buildMjs, /'DevGenSlice'/, 'android-helpers/build.mjs must register DevGenSlice in HELPER_NAMES');

  const javaSrc = fs.readFileSync(path.join(ROOT, slice.source), 'utf8');
  const javaCodeOnly = javaSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\r\n]*/g, '');
  assert.match(javaCodeOnly, /package\s+devgen;/);
  assert.match(javaCodeOnly, /public\s+final\s+class\s+DevGenSlice\b/);
  assert.match(javaCodeOnly, /public\s+static\s+void\s+main\s*\(\s*String\[\]\s+args\s*\)/);
  assert.match(javaCodeOnly, /DEFAULT_FRAME_COUNT\s*=\s*12/);
  assert.match(javaCodeOnly, /MAX_FRAME_COUNT\s*=\s*30/);
  assert.match(javaCodeOnly, /MediaDataSource/);
  assert.match(javaCodeOnly, /MediaExtractor/);
  assert.match(javaCodeOnly, /MediaCodec/);
  assert.match(javaCodeOnly, /COLOR_FormatYUV420Flexible/);
  assert.match(javaCodeOnly, /getOutputImage/);
  assert.match(javaCodeOnly, /getCropRect/);
  assert.match(javaCodeOnly, /SEEK_TO_PREVIOUS_SYNC/);
  assert.match(javaCodeOnly, /uniqueTargetPtsUs/);
  assert.match(javaCodeOnly, /codec\.flush\(\)/);
  assert.match(javaCodeOnly, /Arrays\.binarySearch\(uniqueTargetPtsUs/);
  assert.match(javaCodeOnly, /class\s+YuvRowScratch/);
  assert.match(javaCodeOnly, /readPlaneRow\(/);
  assert.match(javaCodeOnly, /buf\.get\(dst,\s*0,\s*avail\)/);
  assert.doesNotMatch(javaCodeOnly, /\b[yuv]Buf\.get\(/);
  // Ensure Phase 1 never converts tiles or hashes frames before Phase 2 seek+flush
  const flushIdx = javaCodeOnly.indexOf('codec.flush();');
  const convertCallIdx = javaCodeOnly.indexOf('convertCropToTile(', javaCodeOnly.indexOf('decodeWithMediaCodec('));
  const hashCallIdx = javaCodeOnly.indexOf('computeCropYuvHash(', javaCodeOnly.indexOf('decodeWithMediaCodec('));
  assert.ok(flushIdx > 0 && convertCallIdx > flushIdx && hashCallIdx > flushIdx, 'convertCropToTile/computeCropYuvHash must run only in Phase 2 after codec.flush()');
  assert.match(javaCodeOnly, /decodeWithMediaCodec/);
  assert.match(javaCodeOnly, /decodeWithRetriever/);
  assert.match(javaCodeOnly, /retriever_fallback/);
  assert.match(javaCodeOnly, /telemetrySchema/);
  assert.match(javaCodeOnly, /telemetryUnionBounds/);
  assert.match(javaCodeOnly, /exactDuplicateOf/);
  assert.match(javaCodeOnly, /actualPtsMs/);
  assert.match(javaCodeOnly, /parseTimestampsMs/);
  assert.match(javaCodeOnly, /MediaMetadataRetriever/);
  assert.match(javaCodeOnly, /METADATA_KEY_CAPTURE_FRAMERATE/);
  assert.match(javaCodeOnly, /OPTION_CLOSEST_SYNC/);
  assert.match(javaCodeOnly, /usedSyncFallback/);
  assert.match(javaCodeOnly, /syncFallbackCount/);
  assert.match(javaCodeOnly, /sameAs/);
  assert.match(javaCodeOnly, /isDuplicateOfPrevious/);
  assert.match(javaCodeOnly, /duplicateFrameCount/);
  assert.match(javaCodeOnly, /clampCropRect/);
  assert.match(javaCodeOnly, /GRID_GAP_PX/);
  assert.match(javaCodeOnly, /solveBestGrid/);
  assert.match(javaCodeOnly, /solveGridLayout/);
  assert.match(javaCodeOnly, /findMaxSingleSheetCapacity/);
  assert.match(javaCodeOnly, /drawTimestampBadge\(canvas,\s*dstLeft,\s*dstTop,\s*tileWidth,\s*tileHeight,\s*badgeMs,\s*badgeTypeface\)/);
  assert.match(javaCodeOnly, /explicitStartMs/);
  assert.match(javaCodeOnly, /explicitEndMs/);
  assert.match(javaCodeOnly, /explicitTimestampsMs/);
  assert.match(javaCodeOnly, /clampLong/);
  assert.match(javaCodeOnly, /endMs must be greater than startMs/);
  // Ensure all heuristic auto-trim/auto-crop/focusPoint/silent-drop code is gone
  assert.doesNotMatch(javaCodeOnly, /autoTrim|autoCrop|dropSettledDuplicates|droppedDuplicateCount|focusPoint|analyzeMotion|refineCandidatesAndCrop|computeClusterDiff|selectMotionEnergyIndices|buildFocusProbeCrop|diffTouchesFocusEdge|unionCropSpecs|SHORT_ANIM_WINDOW_MS|SUBTLE_DIFF_THRESHOLD|isActive/);
  assert.doesNotMatch(javaCodeOnly, /printStackTrace|java\.net\.|Runtime\.getRuntime\(\)\.exec|ProcessBuilder|VMRuntime|setHiddenApiExemptions/);
});

test('verifySliceHelperConsistency enforces DevGenSlice AST SHA-256, remotePath, requireSha256, ordering, no-fallback, and chmod 444 invariants', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-verify-slice-'));
  try {
    const touchDir = path.join(tempRoot, 'src', 'touch');
    const visionDir = path.join(tempRoot, 'src', 'vision');
    fs.mkdirSync(touchDir, { recursive: true });
    fs.mkdirSync(visionDir, { recursive: true });

    const realManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const realSliceSrc = fs.readFileSync(path.join(ROOT, 'src', 'vision', 'slice-helper.ts'), 'utf8');
    const realCleanDexSrc = fs.readFileSync(path.join(ROOT, 'src', 'touch', 'clean-room-slice-dex.ts'), 'utf8');
    const realDeployerSrc = fs.readFileSync(path.join(ROOT, 'src', 'touch', 'dex-deployer.ts'), 'utf8');

    const slicePath = path.join(visionDir, 'slice-helper.ts');
    const cleanDexPath = path.join(touchDir, 'clean-room-slice-dex.ts');
    const deployerPath = path.join(touchDir, 'dex-deployer.ts');

    const writeBaseline = () => {
      fs.writeFileSync(slicePath, realSliceSrc, 'utf8');
      fs.writeFileSync(cleanDexPath, realCleanDexSrc, 'utf8');
      fs.writeFileSync(deployerPath, realDeployerSrc, 'utf8');
    };

    // Baseline real source passes and reports chmod444Verified: true
    writeBaseline();
    assert.deepEqual(verifySliceHelperConsistency(tempRoot, realManifest), {
      activeTarget: 'cleanRoom',
      chmod444Verified: true,
    });

    // 1. Exported SLICE_DEX_SHA256 fails
    fs.writeFileSync(slicePath, realSliceSrc.replace('const SLICE_DEX_SHA256 =', 'export const SLICE_DEX_SHA256 ='), 'utf8');
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /must remain module-private/);

    // 2. Pinned digest drifting from dex-manifest.json fails
    writeBaseline();
    fs.writeFileSync(
      slicePath,
      realSliceSrc.replace(realManifest.helpers.DevGenSlice.cleanRoom.sha256, '0'.repeat(64)),
      'utf8'
    );
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /SLICE_DEX_SHA256 is/);

    // 3. Altered SLICE_REMOTE_DEX_PATH fails
    writeBaseline();
    fs.writeFileSync(
      slicePath,
      realSliceSrc.replace('devgen-lite-slice-cleanroom-', 'devgen-lite-slice-unverified-'),
      'utf8'
    );
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /SLICE_REMOTE_DEX_PATH must be/);

    // 4. requireSha256 set to false or omitted fails
    writeBaseline();
    fs.writeFileSync(slicePath, realSliceSrc.replace('requireSha256: true', 'requireSha256: false'), 'utf8');
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /requireSha256: true/);

    writeBaseline();
    fs.writeFileSync(slicePath, realSliceSrc.replace(/\s*requireSha256: true,/, ''), 'utf8');
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /requireSha256: true/);

    // 5. Missing in-memory SHA-256 verification before DexDeployer fails
    writeBaseline();
    fs.writeFileSync(
      slicePath,
      realSliceSrc.replace(
        'if (actualSha256 !== SLICE_DEX_SHA256)',
        'if (false && actualSha256 !== SLICE_DEX_SHA256)'
      ),
      'utf8'
    );
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /must verify SHA-256/);

    // 6. Introducing legacy fallback identifier fails
    writeBaseline();
    fs.writeFileSync(slicePath, `${realSliceSrc}\nconst legacyDeployer = undefined;\n`, 'utf8');
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /legacy fallback/);

    // 7. Weakening chmod 444 inside DexDeployer.runDeployment() fails
    writeBaseline();
    fs.writeFileSync(
      deployerPath,
      realDeployerSrc.replace(
        '&& chmod 444 ${this.deployment.remotePath}',
        '&& chmod 644 ${this.deployment.remotePath}'
      ),
      'utf8'
    );
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /chmod 444/);

    // 8. Bypassing DexDeployer with direct chmod inside slice-helper.ts fails
    writeBaseline();
    fs.writeFileSync(slicePath, `${realSliceSrc}\nconst _bypass = 'chmod 444 /data/local/tmp/x.dex';\n`, 'utf8');
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /must deploy solely through DexDeployer/);

    // 9. Running app_process before ensureDeployed() fails
    writeBaseline();
    fs.writeFileSync(
      slicePath,
      realSliceSrc.replace(
        'await deployer.ensureDeployed(bridge, serial);',
        '/* removed */'
      ),
      'utf8'
    );
    assert.throws(() => verifySliceHelperConsistency(tempRoot, realManifest), /ensureDeployed\(\) strictly before/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
