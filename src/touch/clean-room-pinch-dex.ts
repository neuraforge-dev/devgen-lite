/**
 * Clean-room Android DEX payload slot for devgen.DevGenPinch.
 *
 * Status: UNPROVISIONED (pending fresh CI reproducibility build after checking the boolean return
 * value of IInputManager.injectInputEvent in android-helpers/src/devgen/DevGenPinch.java).
 *
 * Never fabricate Base64 DEX bytes or SHA-256 hashes here. Populate only from a verified
 * GitHub Actions DEX Reproducibility artifact after physical-device validation approval.
 */
export const CLEAN_ROOM_PINCH_DEX_BASE64 = '' as const;
