## Summary

<!-- Briefly describe what this PR changes and why. -->

## Change Type

- [ ] Bug fix
- [ ] Feature / enhancement
- [ ] Documentation
- [ ] CI / dependencies / maintenance

## Verification

List exact commands run and their real outcomes. Do **not** claim live-device verification unless tested against a real Android device or emulator.

- [ ] `npm run check:privacy`
- [ ] `npm run check`
- [ ] `npm run test-mcp -- --protocol-only`
- [ ] Live Android device check (describe OS, transport, and tested tool calls — or mark N/A)

## Checklist

- [ ] Preserves the 7-tool stateless hardware-bridge boundary (no heuristic verdicts, report exporters, GUIs, or general shell wrappers).
- [ ] Any handler argument read in `src/mcp/handlers/` is declared in `inputSchema` (`src/mcp/server.ts`) and matches tool descriptions.
- [ ] Documentation stays factual (no invented latency guarantees, token savings, or unverified compatibility claims).
- [ ] No secrets, personal emails, device serials, `.devgen/logs/`, or machine-specific paths included.
- [ ] If touching `src/touch/*-helper.ts`, `src/touch/clean-room-*-dex.ts`, `src/vision/slice-helper.ts`, or `android-helpers/`, source code/build provenance and Apache-2.0 license compatibility are documented.
