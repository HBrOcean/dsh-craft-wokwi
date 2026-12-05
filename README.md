# dsh-craft-wokwi

**Craft Anything × Wokwi for DeepSeek Harness (DSH).**
Bridges the local [Craft Anything](https://github.com/storytold/craft-anything) CLI into DSH as `mcp__craft__*` tools, and ships a **Wokwi dissection pack**: clean-room/deep recipes that dissect the [Wokwi](https://wokwi.com) electronics simulator, plus preset rebuilds of your own Wokwi-style simulator.

把本地 Craft Anything CLI 接入 DeepSeek Harness（`mcp__craft__*` 工具），并内置一套**拆解 Wokwi** 的工作流与知识包：用净室/Deep 模式拆解 Wokwi 电子仿真器，然后重建你自己的 Wokwi 风格仿真器。

```
dsh plugin --profile web add github:HBrOcean/dsh-craft-wokwi#v0.1.0
```

## What it does

1. **MCP bridge** — the bundle inserts `@deepseek-ai/dsh-mcp-client` on the local `craft-anything-cli mcp` process, so Craft Anything's inspection tools register as `mcp__craft__<tool>` (Essentials toolset ≈ 30 tools; more via `mcp__craft__enable_toolset`).
2. **Wokwi dissection recipes** (`wokwi_recipes`) — seven ordered plans of *real* craft-anything tools, verified against `craft-anything-cli 0.6.1`:

| recipe | mode | what it does |
|---|---|---|
| `ui-capture` | clean | `web_site_open` → `web_site_capture` → `web_page_states_capture` → screenshots at 1280/768/390 |
| `flow-record` | clean | `web_walkthrough_check` → `web_walkthrough_record` (open Blink starter, press Play, serial monitor) |
| `js-anatomy` | deep | `web_page_js_analyze` → `web_modules_trace` → `web_scripts_save` → `js_sources_restore` → `js_app_map` → `js_runtime_code_match` → `web_coverage_measure` |
| `behavior-taps` | deep | `web_page_watch` → `web_listeners_list` → `web_mcp_tools_list` while the simulator runs |
| `offline-standin` | clean | walkthrough HAR → `web_standin_build` → `web_standin_start` for the rebuilt front end |
| `diagram-format` | clean | `core_target_open` on a `diagram.json` sample (+ `wokwi-cli lint` as external opinion) |
| `rebuild` | build | `rebuild_start` → `rebuild_status` → `web_pixels_compare` → `project_preview` |

3. **Wokwi knowledge pack** (`wokwi_notes`) — the distillate a rebuild agent needs: the five-layer architecture (user code → `diagram.json` → avr8js/rp2040js/ESP32/STM32 engines → Lit web-component parts → wokwi-cli), the `diagram.json` schema (parts/connections + `v`/`h`/`*` wire placement mini-language), the part type registry, the peripheral support matrix, the open-source repos that are legal to read (`wokwi/avr8js`, `wokwi/wokwi-elements`, `wokwi/rp2040js`, `wokwi/wokwi-cli`, `wokwi/wokwi-docs`), and the clean-room rules.
4. **Preset rebuilds** (`wokwi_rebuild`) — fire-and-forget launcher with four presets: `simulator-ui`, `diagram-viewer`, `blink-sim`, `led-matrix`. Output goes to a log file; poll with `craft_cli ["rebuild_status"]`.
5. **Status page + composer chip** — sidebar panel with install/mode/bridge/recipes/knowledge cards (中文 / English switch), and one chip in the composer that switches clean room ↔ deep.
6. **Verified installer** (`craft_install`) — downloads the official release and **verifies SHA256 against `SHA256SUMS.txt`** before unpacking; a successful install restarts the MCP bridge onto the new CLI.

## Tools

| tool | purpose |
|---|---|
| `craft_status` | install report, Wokwi prerequisites (claude agent, Chromium, wokwi-cli), recipes/presets |
| `craft_cli` | run any `craft-anything-cli` subcommand verbatim |
| `craft_install` | SHA256-verified CLI install/update |
| `craft_mode` | read or switch clean room ↔ deep (drains in-flight calls, no DSH reconnect) |
| `craft_bridge` | bridge on/off + allowlist (preset `wokwi` = `core_* web_* js_* build_*`) |
| `wokwi_recipes` | list recipes / show one in full with ready-to-run commands |
| `wokwi_notes` | knowledge pack (whole or one section, zh/en) |
| `wokwi_rebuild` | start a preset rebuild in the background |

## Install

```sh
dsh plugin --profile web add github:HBrOcean/dsh-craft-wokwi#v0.1.0
```

The plugin boots without the CLI (`failOnStartupError: false`); run `craft_install` (tool or status page) to fetch `craft-anything-cli`, then the `mcp__craft__*` tools appear after the bridge restarts. For rebuilds you also need a signed-in `claude` coding agent; the browser tools need a locally installed Chromium/Chrome.

**Self-update**: the status page carries a "Check for updates" card — it compares the loaded version against the newest GitHub release and, when confirmed, runs the Harness' own package manager on the profile that depends on this plugin (`dsh plugin --profile <p> add github:<owner>/<repo>#v<latest>`, pinned to the release tag), then offers a safe restart (detached helper, pending marker, never touches other processes). The repo is derived from this package's `repository.url`; override with `CRAFT_WOKWI_REPO`. A failed release lookup only changes the report — the update path is offline-safe.

## Configuration knobs (row config in a profile patch)

```yaml
config:
  cliPath: 'C:\path\to\craft-anything-cli.exe'   # override CLI discovery
  installDir: 'D:\craft-wokwi'                   # override the install root
  projectDir: 'D:\craft-wokwi\work'              # default cwd for craft_cli
```

Environment overrides live in `<root>/env.json` (`CRAFT_ANYTHING_CLI`, `GHIDRA_INSTALL_DIR`, …), editable from the page or the env route. `CRAFT_ANYTHING_MCP_ARGS` adds MCP-server flags (e.g. `--all-tools`), `CRAFT_WOKWI_HTTP_TOKEN` pins the management-token.

## Clean room notice

Use Craft Anything on software you own or are allowed to examine. Wokwi's own open-source repos are MIT/ISC — reading them is fine. Rebuilds recreate layout and behaviour from evidence; do not copy Wokwi logos, part artwork or marketing text.

## Development

```sh
node tests/run.mjs            # manifest + host tool smoke tests
node tests/update.test.mjs    # update service: version compare, repo derivation, profile discovery
node tests/client.test.mjs    # client.js module-load contract (fake browser env)
node tests/e2e-real-cli.cjs   # drives the bridge against a real craft-anything-cli (needs it at /tmp/...)
```

`samples/blink/diagram.json` is the target for the `diagram-format` recipe (verified on 0.6.1: clean room refuses file targets, so that recipe runs in deep mode; session state only survives inside one MCP session, which is why recipes run through `mcp__craft__*` rather than one-shot CLI subcommands).

The E2E test speaks line-framed JSON-RPC to `scripts/mcp-bridge.cjs` exactly like `dsh-mcp-client` does and verifies: handshake, Essentials `tools/list`, a real `tools/call`, the `bridge.json` allowlist filter, and the clean→deep child swap with in-place restart.

## Credits

- [Craft Anything](https://github.com/storytold/craft-anything) (storytold) — MIT OR Apache-2.0
- MCP bridge, HTTP auth and installer adapted from [Fanqi89/dsh-craft-anything](https://github.com/Fanqi89/dsh-craft-anything) — MIT
- Wokwi facts distilled from [wokwi/wokwi-docs](https://github.com/wokwi/wokwi-docs) and the Wokwi open-source repos

## License

MIT — see [LICENSE](LICENSE).
