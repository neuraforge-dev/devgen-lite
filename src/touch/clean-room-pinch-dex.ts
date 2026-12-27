/**
 * Clean-room Android DEX payload slot for devgen.DevGenPinch.
 *
 * Status: UNPROVISIONED (CI-reproducible DEX 038, 7,208 B,
 * sha256=eb04b16e373e18c8612aa93887140e4fcedd1a6840a0bb2dfaee8f90c39ad448,
 * status "ci_reproducible_pending_device_validation"; pending physical-device validation and
 * promotion approval). Production execution remains on `legacyEmbedded`.
 *
 * Never fabricate Base64 DEX bytes or SHA-256 hashes here. Populate only from a verified
 * GitHub Actions DEX Reproducibility artifact after physical-device validation approval.
 */
export const CLEAN_ROOM_PINCH_DEX_BASE64 = '' as const;
