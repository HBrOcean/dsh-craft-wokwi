# Changelog

## 0.1.0 — 2026-12-05

First release.

- MCP bridge bundle: `@deepseek-ai/dsh-mcp-client` on the local `craft-anything-cli mcp` process, tools registered as `mcp__craft__*` (Essentials toolset ≈ 30 tools).
- Wokwi dissection layer:
  - `wokwi_recipes` — seven recipes (ui-capture, flow-record, js-anatomy, behavior-taps, offline-standin, diagram-format, rebuild) built from real craft-anything 0.6.1 tool names.
  - `wokwi_notes` — knowledge pack: five-layer architecture, diagram.json schema, part registry, peripheral matrix, repos, study targets, clean-room rules (zh/en).
  - `wokwi_rebuild` — four preset rebuilds (simulator-ui, diagram-viewer, blink-sim, led-matrix), fire-and-forget with log files.
- Host tools: `craft_status`, `craft_cli`, `craft_install` (SHA256-verified), `craft_mode`, `craft_bridge` (preset `wokwi`).
- Web page (sidebar panel + composer mode chip, 中文/English) over token-guarded `/craft-wokwi/api/*` routes.
- Plugin self-update service (from the reference plugin): GitHub release check, pinned-tag update via the Harness package manager, safe detached Harness restart (scripts/restart-dsh.mjs) with a pending marker; repo derived from package.json, override with CRAFT_WOKWI_REPO; offline-safe (failures only change the report).
- Management routes `/craft-wokwi/api/update` (GET report / POST check|install) and `/craft-wokwi/api/restart` (POST), behind the guarded auth.
- Status page: "Plugin update" card (check / update / restart, job log, manual command fallback).
- Verified: `craft-anything-cli 0.6.1` behind the bridge — handshake, tools/list, real tools/call, allowlist filter, clean→deep in-place child swap (tests/e2e-real-cli.cjs); diagram-format recipe run for real in one deep MCP session.
