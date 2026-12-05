// dsh-craft-wokwi — Host half.
//
// Adds the Wokwi dissection layer on top of the Craft Anything MCP bridge that the bundle
// inserts (@deepseek-ai/dsh-mcp-client -> `mcp__craft__*`). Tools beside the bridge:
//   craft_status   what the local Craft Anything install can do right now (Wokwi-aware)
//   craft_cli      run any craft-anything-cli subcommand (rebuild, doctor, report, ...)
//   craft_install  download / update the official CLI build for this machine (SHA256-verified)
//   craft_mode     read or switch clean room <-> deep
//   craft_bridge   turn the MCP bridge on/off and trim the mcp__craft__* allowlist
//   wokwi_recipes  the Wokwi dissection recipes (study plans with real tool calls)
//   wokwi_notes    the Wokwi knowledge pack (architecture, diagram.json, parts, engines)
//   wokwi_rebuild  start a rebuild from a Wokwi preset, fire-and-forget with a log file
//
// Everything here only reads local state or runs the local CLI. No network call is made
// except by craft_install, which downloads the official release.
// The MCP bridge + HTTP auth modules are adapted from the MIT-licensed
// Fanqi89/dsh-craft-anything plugin.

import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TOKEN_ROUTE_AUTH, guarded, tokenRouteHandler, craftRouteAuth } from './http-auth.mjs'
import { createUpdateService, UPDATE_ROUTE, RESTART_ROUTE, RESTART_SCRIPT } from './update.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')
const INSTALLER_NODE = path.join(PACKAGE_DIR, 'scripts', 'install-cli.mjs')
const INSTALLER_PS1 = path.join(PACKAGE_DIR, 'scripts', 'install-cli.ps1')
const KNOWLEDGE = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'wokwi', 'knowledge.json'), 'utf8'))
const RECIPES = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'wokwi', 'recipes.json'), 'utf8'))

const IS_WINDOWS = process.platform === 'win32'
const EXE_NAME = IS_WINDOWS ? 'craft-anything-cli.exe' : 'craft-anything-cli'
const WOKWI_CLI_NAME = IS_WINDOWS ? 'wokwi-cli.exe' : 'wokwi-cli'

const DEFAULT_ROOT = path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.dsh', 'plugins-data', 'craft-wokwi')

const MAX_CAPTURE = 200_000

/** Rebuild presets: each maps to a documented `craft-anything-cli rebuild` invocation. */
const REBUILD_PRESETS = {
  'simulator-ui': {
    target: 'https://wokwi.com',
    request: 'Recreate the Wokwi simulator editor page from the captured evidence: a parts palette, a canvas grid with draggable part symbols, the code panel and the serial monitor, plus play/stop controls. React + TypeScript, no copied artwork — redraw all part symbols.',
    note: 'full editor page (clean room; pair with the ui-capture recipe first)',
  },
  'diagram-viewer': {
    target: 'https://wokwi.com',
    request: 'Recreate a diagram.json circuit viewer: parse diagram.json (parts, connections, the v/h wire placement mini-language) and render parts and colored wires on a canvas with pan/zoom. React + TypeScript.',
    note: 'the circuit-format core, a good first target',
  },
  'blink-sim': {
    target: 'https://wokwi.com',
    request: 'Recreate a minimal Arduino Uno + LED simulator: render the Uno board and one LED from diagram.json, compile-free simulation of a Blink sketch loop with honest 16 ms/1 s timing, serial monitor printing "Hello". Vanilla TypeScript, no copied artwork.',
    note: 'smallest end-to-end slice: one board, one LED, one sketch',
  },
  'led-matrix': {
    target: 'https://wokwi.com',
    request: 'Recreate a wokwi-led-matrix style part renderer: an attrs-driven WS2812 matrix (rows, cols, progressive/serpentine layout, brightness, pixelShape) that daisy-chains from a data pin and throttles repaints like the original (PWM + display refresh). Canvas or WebGL.',
    note: 'the classic hard rendering case, isolated',
  },
}

function pluginVersion() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

function existsFile(candidate) {
  if (!candidate) return false
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

/** Version-ish descending order so `0.10.0` wins over `0.9.0`. */
function newestFirst(names) {
  const score = (name) => name.split(/[^0-9]+/).filter(Boolean).map((part) => Number(part))
  return [...names].sort((a, b) => {
    const av = score(a)
    const bv = score(b)
    for (let i = 0; i < Math.max(av.length, bv.length); i += 1) {
      const d = (bv[i] ?? -1) - (av[i] ?? -1)
      if (d !== 0) return d
    }
    return 0
  })
}

function installRoot(config = {}) {
  return config.installDir || process.env.CRAFT_ANYTHING_ROOT || DEFAULT_ROOT
}

function resolveCli(config = {}) {
  const root = installRoot(config)
  const explicit = config.cliPath || process.env.CRAFT_ANYTHING_CLI || readEnvFile(config).CRAFT_ANYTHING_CLI
  if (explicit && existsFile(explicit)) return { cli: explicit, root, source: 'config' }
  // A stale CRAFT_ANYTHING_CLI must not hide a working install: fall through to the scan.
  const staged = path.join(root, 'bin', EXE_NAME)
  if (existsFile(staged)) return { cli: staged, root, source: 'bin' }
  const seenVersions = new Set()
  const versioned = newestFirst(listDirs(root))
    .filter((name) => {
      const key = name.replace(/^v/i, '')
      if (seenVersions.has(key)) return false
      seenVersions.add(key)
      return true
    })
    .map((name) => path.join(root, name, EXE_NAME))
  const found = versioned.find(existsFile)
  if (found) return { cli: found, root, source: 'versioned' }
  return { cli: null, root, source: explicit ? 'config-missing' : 'missing', tried: explicit || undefined }
}

// --- analysis mode: the MCP server reads its mode once at startup, so the launcher keeps it in
// mode.json and the bridge swaps the CLI child when the file changes.

function modeFile(config = {}) {
  return path.join(installRoot(config), 'mode.json')
}

function stateFile(config = {}) {
  return path.join(installRoot(config), 'mcp.state.json')
}

function readMode(config = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(modeFile(config), 'utf8'))
    return parsed && parsed.mode === 'deep' ? 'deep' : 'clean'
  } catch {
    return 'clean'
  }
}

function readMcpState(config = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(config), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    return {
      mode: parsed.mode === 'deep' ? 'deep' : 'clean',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      args: Array.isArray(parsed.args) ? parsed.args.map(String) : [],
      cli: typeof parsed.cli === 'string' ? parsed.cli : null,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      pid: Number.isFinite(parsed.pid) ? parsed.pid : null,
      switching: parsed.switching === true,
      pendingCalls: Number.isFinite(parsed.pendingCalls) ? parsed.pendingCalls : 0,
      restarts: Number.isFinite(parsed.restarts) ? parsed.restarts : 0,
    }
  } catch {
    return null
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Persist the mode and wait (bounded) until the MCP server reports it is running in that mode. */
async function setMode(config, mode) {
  const wanted = mode === 'deep' ? 'deep' : 'clean'
  const before = readMcpState(config)
  const root = installRoot(config)
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(modeFile(config), `${JSON.stringify({ mode: wanted, changedAt: new Date().toISOString() }, null, 2)}\n`)
  if (before && before.mode === wanted) {
    return { mode: wanted, changed: false, applied: true, restarted: false, note: 'the MCP server was already running in this mode' }
  }
  if (!before) {
    return {
      mode: wanted,
      changed: true,
      applied: true,
      restarted: false,
      note: 'mode saved; the bridge is not running in this Harness yet, so it will start in this mode next time.',
    }
  }
  const configured = Number(process.env.CRAFT_ANYTHING_DRAIN_MS)
  const drainMs = Number.isFinite(configured) && configured > 0 ? Math.min(120_000, Math.max(1_000, configured)) : 20_000
  const deadline = Date.now() + drainMs + 6_000
  const beforeRestarts = Number.isFinite(before.restarts) ? before.restarts : 0
  while (Date.now() < deadline) {
    const state = readMcpState(config)
    if (state && state.mode === wanted) {
      return { mode: wanted, changed: true, applied: true, restarted: state.restarts > beforeRestarts, switching: false, server: state }
    }
    await sleep(200)
  }
  return {
    mode: wanted,
    changed: true,
    applied: false,
    restarted: false,
    note: 'mode.json was written, but the MCP bridge is still draining in-flight calls; the tool list refreshes automatically when the switch finishes.',
    server: readMcpState(config),
  }
}

function run(command, args, options = {}) {
  const { cwd, timeoutMs = 120_000, signal, env, shell, verbatim } = options
  return new Promise((resolve) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let child
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        env: env || process.env,
        shell: shell === true,
        windowsVerbatimArguments: verbatim === true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ code: null, stdout, stderr: String(error?.message || error), timedOut: false, error: String(error?.message || error), ms: 0 })
      return
    }
    const killHard = () => {
      if (!child) return
      try { if (!child.killed) child.kill('SIGTERM') } catch { /* already gone */ }
      // craft-anything exits on the SECOND SIGTERM (its ctrlc handler flushes and exits on the
      // second signal) and ignores the first, so send a second one, then SIGKILL, then settle.
      setTimeout(() => { try { child.kill('SIGTERM') } catch { /* already gone */ } }, 150).unref?.()
      setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } }, 1200).unref?.()
      setTimeout(() => finish(null, 'killed after timeout'), 2500).unref?.()
    }
    const onAbort = () => killHard()
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true
        killHard()
      }, timeoutMs)
      : null
    const finish = (code, errorMessage) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve({
        code: code ?? (timedOut ? null : 0),
        stdout: stdout.slice(0, MAX_CAPTURE),
        stderr: stderr.slice(0, MAX_CAPTURE),
        timedOut,
        ms: Date.now() - started,
        ...(errorMessage ? { error: errorMessage } : {}),
      })
    }
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('error', (error) => finish(null, String(error?.message || error)))
    child.on('close', (code) => finish(code))
  })
}

const whichCache = new Map()
const WHICH_TTL_MS = 60_000

function which(name) {
  const cached = whichCache.get(name)
  if (cached && Date.now() - cached.at < WHICH_TTL_MS) return cached.value
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const exts = IS_WINDOWS ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : ['']
  let found = null
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext)
      if (existsFile(candidate)) { found = candidate; break }
    }
    if (found) break
  }
  whichCache.set(name, { at: Date.now(), value: found })
  return found
}

const VERSION_TTL_MS = 5 * 60_000
const ENGINES_TTL_MS = 10 * 60_000
const probeCache = { cli: null, version: null, versionAt: 0, engines: null, enginesAt: 0 }

function invalidateProbes() {
  probeCache.cli = null
  probeCache.version = null
  probeCache.versionAt = 0
  probeCache.engines = null
  probeCache.enginesAt = 0
  whichCache.clear()
  statusCache = { at: 0, report: null }
}

/** Environment for spawned CLI processes: the Harness env plus install-time overrides. */
function envForChild(config = {}) {
  return { ...process.env, ...readEnvFile(config) }
}

function proxyUrl() {
  return process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy || ''
}

// --- env.json: install-time overrides (CRAFT_ANYTHING_CLI, GHIDRA_INSTALL_DIR, ...) -------------

const ENV_FILE = 'env.json'

function envFile(config = {}) {
  return path.join(installRoot(config), ENV_FILE)
}

function readEnvFile(config = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(envFile(config), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const env = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string' && value) env[key] = value
    }
    return env
  } catch {
    return {}
  }
}

function writeEnvFile(config, patch) {
  const merged = { ...readEnvFile(config), ...patch }
  fs.mkdirSync(installRoot(config), { recursive: true })
  fs.writeFileSync(envFile(config), `${JSON.stringify(merged, null, 2)}\n`)
  return merged
}

function removeEnvKey(config, key) {
  const current = { ...readEnvFile(config) }
  delete current[key]
  fs.mkdirSync(installRoot(config), { recursive: true })
  fs.writeFileSync(envFile(config), `${JSON.stringify(current, null, 2)}\n`)
  return current
}

async function enginesList(config = {}) {
  const resolved = resolveCli(config)
  if (!resolved.cli) return null
  const now = Date.now()
  if (probeCache.engines && probeCache.cli === resolved.cli && now - probeCache.enginesAt < ENGINES_TTL_MS) return probeCache.engines
  const result = await run(resolved.cli, ['engines_list', '--json', '{}'], { timeoutMs: 30_000, env: envForChild(config) })
  if (result.code !== 0) return null
  try {
    const parsed = JSON.parse(result.stdout)
    const data = parsed && parsed.result ? parsed.result : parsed
    probeCache.cli = resolved.cli
    probeCache.enginesAt = Date.now()
    probeCache.engines = data
    return data
  } catch {
    return null
  }
}

async function statusReport(config = {}, options = {}) {
  const refresh = options.full === true
  const resolved = resolveCli(config)
  const report = {
    plugin: { id: 'dsh-craft-wokwi', version: pluginVersion(), packageDir: PACKAGE_DIR },
    installed: Boolean(resolved.cli),
    cliPath: resolved.cli,
    cliSource: resolved.source,
    root: resolved.root,
    version: null,
    versions: listDirs(resolved.root),
    prerequisites: {
      codingAgent: which('claude') || which('claude.cmd') || null,
      wokwiCli: which(WOKWI_CLI_NAME) || null,
      chromium: null,
    },
    mcp: {
      serverName: 'craft',
      toolPrefix: 'mcp__craft__',
      defaultToolCount: 30,
      notes: 'The MCP server lists the Essentials toolset; enable more groups for this Harness process with mcp__craft__list_toolsets and mcp__craft__enable_toolset. The Wokwi recipes use the web_*/js_* tools, so enable the browser and javascript toolsets for the deep recipes.',
    },
    wokwi: {
      knowledgeSections: ['architecture', 'diagramJson', 'partRegistry', 'peripheralMatrix', 'repos', 'studyTargets', 'cleanRoomRules'],
      recipes: RECIPES.recipes.map((recipe) => recipe.id),
      rebuildPresets: Object.keys(REBUILD_PRESETS),
    },
    mode: readMode(config),
    mcpState: readMcpState(config),
    notes: [],
    noteCodes: [],
  }
  if (!resolved.cli) {
    report.notes.push('craft-anything-cli was not found. Run the craft_install tool, then reload the plugin.')
    return report
  }
  if (probeCache.cli !== resolved.cli) {
    probeCache.cli = resolved.cli
    probeCache.version = null
    probeCache.versionAt = 0
    probeCache.engines = null
    probeCache.enginesAt = 0
  }
  const now = Date.now()
  if (!refresh && probeCache.version && now - probeCache.versionAt < VERSION_TTL_MS) {
    report.version = probeCache.version
  } else {
    const version = await run(resolved.cli, ['--version'], { timeoutMs: 20_000, env: envForChild(config) })
    report.version = (version.stdout || version.stderr || '').trim().split(/\r?\n/)[0] || null
    probeCache.version = report.version
    probeCache.versionAt = Date.now()
    if (version.code !== 0) report.notes.push(`\`--version\` exited ${version.code}: ${(version.stderr || '').trim().slice(0, 400)}`)
  }
  if (!refresh && probeCache.engines && now - probeCache.enginesAt < ENGINES_TTL_MS) {
    report.enginesSummary = probeCache.engines
  } else {
    const data = await enginesList(config)
    if (data) {
      const engines = Array.isArray(data.engines) ? data.engines : []
      const summary = { analysisMode: typeof data.analysis_mode === 'string' ? data.analysis_mode : null }
      summary.chromium = engines.find((engine) => engine && engine.id === 'chromium') || null
      report.enginesSummary = summary
      probeCache.engines = summary
      probeCache.enginesAt = Date.now()
    }
  }
  if (report.enginesSummary && report.enginesSummary.chromium) {
    report.prerequisites.chromium = report.enginesSummary.chromium.found ? String(report.enginesSummary.chromium.found) : null
  }
  if (!report.prerequisites.codingAgent) {
    report.notes.push('No `claude` coding agent on PATH: study and inspect tools work, but `rebuild` needs a coding agent signed in (see `craft-anything-cli doctor`).')
    report.noteCodes.push('no-coding-agent')
  }
  if (!report.prerequisites.chromium) {
    report.notes.push('No Chromium-based browser detected by the CLI: the browser tools used by every Wokwi UI recipe need one (Chrome/Chromium installed locally is enough).')
    report.noteCodes.push('no-chromium')
  }
  if (report.mode === 'clean') {
    report.notes.push('Clean room is on: the js-anatomy and behavior-taps recipes need deep mode (craft_mode {"mode":"deep"}).')
    report.noteCodes.push('clean-room-limits-deep-recipes')
  }
  return report
}

function renderStatus(value) {
  const lines = []
  lines.push(value.installed ? `Craft Anything CLI: ${value.version || 'unknown version'}` : 'Craft Anything CLI: NOT INSTALLED')
  if (value.cliPath) lines.push(`  binary: ${value.cliPath} (${value.cliSource})`)
  lines.push(`  install root: ${value.root}`)
  if (value.versions?.length) lines.push(`  versions: ${value.versions.join(', ')}`)
  lines.push('')
  lines.push(`MCP bridge: server "${value.mcp.serverName}" -> ${value.mcp.toolPrefix}* (${value.mcp.defaultToolCount} tools by default)`)
  lines.push(`  mode: ${value.mode === 'deep' ? 'deep (reads code, files and page source)' : 'clean room (nothing inside a target is read)'}${
    value.mcpState && value.mcpState.mode !== value.mode ? ` — note: the running server still reports ${value.mcpState.mode}; it switches on the next reconnect` : ''
  }`)
  if (value.mcpState) {
    lines.push(`  bridge: craft-anything ${value.mcpState.version || '?'}${value.mcpState.pid ? ` (pid ${value.mcpState.pid})` : ''}${value.mcpState.startedAt ? `, started ${value.mcpState.startedAt}` : ''}`)
  }
  lines.push(`  coding agent: ${value.prerequisites.codingAgent || 'not found on PATH'}`)
  lines.push(`  chromium (browser tools): ${value.prerequisites.chromium || 'not detected'}`)
  lines.push(`  wokwi-cli (optional lint): ${value.prerequisites.wokwiCli || 'not installed'}`)
  lines.push(`  recipes: ${value.wokwi.recipes.join(', ')}`)
  lines.push(`  rebuild presets: ${value.wokwi.rebuildPresets.join(', ')}`)
  for (const note of value.notes) lines.push(`note: ${note}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

// --- tools ---------------------------------------------------------------------------------------

function statusTool(config) {
  return {
    name: 'craft_status',
    description:
      'Report the local Craft Anything install for the Wokwi workflow: CLI path and version, capability counts, coding-agent / Chromium / wokwi-cli availability, how the MCP bridge is wired (mcp__craft__*), and which Wokwi recipes and rebuild presets are available. Read-only; results are cached for a few minutes, pass refresh:true to re-run the CLI probes.',
    parameters: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Re-run `craft-anything-cli --version` and `engines_list` instead of using the cache.' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => renderStatus(value),
    },
    async execute(args) {
      return statusReport(config, { full: args?.refresh === true })
    },
  }
}

function cliTool(config) {
  return {
    name: 'craft_cli',
    description:
      'Run the local craft-anything-cli with any arguments and return exit code, stdout and stderr. Use it for the workflow commands that are not MCP tools: `rebuild <target> "<what you want>" [--rounds N]`, `doctor`, `setup`, `report`, `commands`, `capabilities`, or any tool as a dashed subcommand with --json (e.g. ["web-site-open","--json","{\\"url\\":\\"https://wokwi.com\\"}"]). Argument array is passed verbatim (no shell). Long commands need a large timeoutMs; when the call is cancelled the child process is killed.',
    parameters: {
      type: 'object',
      properties: {
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact CLI arguments, e.g. ["doctor"] or ["web-site-open","--json","{\\"url\\":\\"https://wokwi.com\\"}"].',
        },
        cwd: { type: 'string', description: 'Working directory for the command (defaults to the configured project directory or the current directory).' },
        timeoutMs: { type: 'integer', description: 'Kill the command after this many milliseconds (default 120000, 0 = no timeout).' },
        maxOutputChars: { type: 'integer', description: 'Trim each stream to this many characters for the model (default 6000, max 60000). The exit code is always reported.' },
      },
      required: ['args'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => {
        const lines = [`$ ${value.command}`, `exit ${value.exitCode ?? 'null'}${value.timedOut ? ' (timed out, killed)' : ''} in ${value.ms} ms`]
        if (value.stdout) lines.push('--- stdout ---', value.stdout.trimEnd())
        if (value.stderr) lines.push('--- stderr ---', value.stderr.trimEnd())
        if (!value.stdout && !value.stderr) lines.push('(no output)')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const resolved = resolveCli(config)
      if (!resolved.cli) {
        throw new Error('craft-anything-cli is not installed. Run craft_install first (it downloads the official build and verifies its SHA256).')
      }
      const argv = Array.isArray(args?.args) ? args.args.map(String) : []
      if (argv.length === 0) throw new Error('args must contain at least one CLI argument, e.g. ["commands"].')
      const timeoutMs = Number.isFinite(args?.timeoutMs) ? Math.max(0, Math.trunc(args.timeoutMs)) : 120_000
      const cwd = args?.cwd ? path.resolve(String(args.cwd)) : (config.projectDir || undefined)
      const maxChars = Math.min(60_000, Math.max(500, Number.isFinite(args?.maxOutputChars) ? Math.trunc(args.maxOutputChars) : 6_000))
      const result = await run(resolved.cli, argv, { cwd, timeoutMs, signal: exec?.signal, env: envForChild(config) })
      const command = [resolved.cli, ...argv].map((part) => (/[\s"]/.test(part) ? JSON.stringify(part) : part)).join(' ')
      const trim = (text) => {
        const value = text.trimEnd()
        if (value.length <= maxChars) return value
        return `${value.slice(0, maxChars)}\n... [${value.length - maxChars} more characters trimmed; raise maxOutputChars or read the CLI output yourself]`
      }
      const payload = {
        ok: result.code === 0,
        exitCode: result.timedOut ? null : result.code,
        timedOut: Boolean(result.timedOut),
        stdout: trim(result.stdout),
        stderr: trim(result.stderr),
        command,
        ms: result.ms,
      }
      if (result.error) payload.error = result.error
      return payload
    },
  }
}

function installTool(config) {
  return {
    name: 'craft_install',
    description:
      'Download or update the official Craft Anything CLI for this machine from github.com/storytold/craft-anything releases into the plugin data directory, verifying the release SHA256 before unpacking. Linux uses the release tarball; macOS the universal CLI zip; Windows the portable zip. Uses the system proxy. A successful install asks the running MCP bridge to restart so it picks up the new CLI (no Harness restart needed).',
    parameters: {
      type: 'object',
      properties: {
        version: { type: 'string', description: 'Release tag such as "v0.6.1", or "latest" (default).' },
        force: { type: 'boolean', description: 'Re-download even when that version is already present.' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.output || (value.ok ? 'done' : 'failed') }],
    },
    async execute(args, exec) {
      const version = typeof args?.version === 'string' && args.version.trim() ? args.version.trim() : 'latest'
      let result
      if (IS_WINDOWS) {
        if (!existsFile(INSTALLER_PS1)) throw new Error(`installer script is missing from the plugin package: ${INSTALLER_PS1}`)
        const single = (value) => String(value).replace(/'/g, "''")
        const command = [
          '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
          "$ProgressPreference='SilentlyContinue'",
          '[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12',
          "& '" + single(INSTALLER_PS1) + "' -Version '" + single(version) + "'" + (args?.force ? ' -Force' : '') + (config.installDir ? " -Root '" + single(config.installDir) + "'" : ''),
        ].join('; ')
        result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { timeoutMs: 900_000, signal: exec?.signal, env: envForChild(config) })
      } else {
        if (!existsFile(INSTALLER_NODE)) throw new Error(`installer script is missing from the plugin package: ${INSTALLER_NODE}`)
        const argv = [INSTALLER_NODE, '--version', version]
        if (args?.force) argv.push('--force')
        if (config.installDir) argv.push('--root', config.installDir)
        const env = { ...envForChild(config), ELECTRON_RUN_AS_NODE: '1' }
        result = await run(process.execPath, argv, { timeoutMs: 900_000, signal: exec?.signal, env })
      }
      const text = [result.stdout, result.stderr].filter(Boolean).join('\n').trimEnd()
      const payload = {
        ok: result.code === 0,
        exitCode: result.code,
        output: text.length > 8_000 ? `${text.slice(0, 8_000)}\n... [trimmed]` : (text || '(installer printed nothing)'),
        ms: result.ms,
      }
      if (payload.ok) {
        try {
          fs.mkdirSync(installRoot(config), { recursive: true })
          fs.writeFileSync(path.join(installRoot(config), 'mcp.restart'), `${new Date().toISOString()}\n`)
        } catch { /* the restart marker is best effort */ }
        invalidateProbes()
        payload.output += '\n\nThe running MCP bridge restarts now to use the new CLI (its tool list re-syncs in a second or two).'
      }
      if (!payload.ok) {
        payload.output += '\n\nIf the download failed, check the system proxy and try `craft_cli` with ["--version"] afterwards.'
      }
      return payload
    },
  }
}

function modeTool(config) {
  return {
    name: 'craft_mode',
    description:
      'Read or switch the analysis mode of the Craft Anything MCP bridge. "clean" (clean room) is the default: nothing inside a target is read, only what a visitor sees. "deep" lets every tool read code, files and page source, for private use — the wokwi js-anatomy and behavior-taps recipes need it. The MCP server reads the mode once at startup, so switching swaps the CLI child inside the bridge: the mcp__craft__ tool list re-syncs in a second or two, and calls in flight are drained first. Call with no mode to just read it.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['clean', 'deep'], description: 'Leave out to read the current mode.' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => {
        const lines = [`Craft Anything mode: ${value.mode === 'deep' ? 'deep' : 'clean room'}`]
        if (value.changed) lines.push(value.applied ? '  switched; the CLI child was swapped and the tool list re-syncs' : '  mode.json written; the server has not confirmed the new mode yet')
        if (value.note) lines.push(`  ${value.note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const requested = args && typeof args.mode === 'string' ? args.mode : null
      if (requested === null) {
        return { mode: readMode(config), changed: false, applied: true, restarted: false, server: readMcpState(config) }
      }
      if (requested !== 'clean' && requested !== 'deep') throw new Error('mode must be "clean" or "deep".')
      const result = await setMode(config, requested)
      if (!result.applied) return { ...result, mode: readMode(config) }
      return result
    },
  }
}

// --- MCP bridge on/off + tool allowlist ----------------------------------------------------------

const BRIDGE_FILE = 'bridge.json'
const DEFAULT_BRIDGE = { enabled: true, allow: [] }

function bridgeFile(config = {}) {
  return path.join(installRoot(config), BRIDGE_FILE)
}

function readBridge(config = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(bridgeFile(config), 'utf8'))
    return {
      enabled: !(parsed && parsed.enabled === false),
      allow: parsed && Array.isArray(parsed.allow)
        ? parsed.allow.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim())
        : [],
      updatedAt: parsed && typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    }
  } catch {
    return { enabled: DEFAULT_BRIDGE.enabled, allow: DEFAULT_BRIDGE.allow.slice(), updatedAt: null }
  }
}

function writeBridge(config = {}, patch = {}) {
  const current = readBridge(config)
  const next = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    allow: Array.isArray(patch.allow)
      ? patch.allow.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim())
      : current.allow,
    updatedAt: new Date().toISOString(),
  }
  fs.mkdirSync(installRoot(config), { recursive: true })
  fs.writeFileSync(bridgeFile(config), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

/** Presets keep the context small: only the toolsets the Wokwi workflow needs. */
const BRIDGE_PRESETS = {
  all: [],
  wokwi: ['core_*', 'web_*', 'js_*', 'build_*'],
  investigation: ['core_*', 'web_*', 'js_*', 'native_*', 'formats_*'],
  minimal: ['core_*'],
}

function bridgeReport(config = {}) {
  const bridge = readBridge(config)
  let state = null
  try { state = JSON.parse(fs.readFileSync(stateFile(config), 'utf8')) } catch { /* bridge not running */ }
  return {
    ok: true,
    bridge,
    presets: Object.keys(BRIDGE_PRESETS),
    bridgeFile: bridgeFile(config),
    tools: state && state.tools && Number.isFinite(state.tools.visible) ? state.tools : null,
    switching: Boolean(state && state.switching === true),
    server: state
      ? { mode: state.mode === 'deep' ? 'deep' : 'clean', pid: Number.isFinite(state.pid) ? state.pid : null, startedAt: typeof state.startedAt === 'string' ? state.startedAt : null }
      : null,
  }
}

function bridgeTool(config) {
  return {
    name: 'craft_bridge',
    description:
      'Turn the MCP bridge on/off and limit which mcp__craft__* tools DSH registers in the context. The bridge proxy answers tools/list from <root>/bridge.json and emits notifications/tools/list_changed, so dsh-mcp-client re-syncs in about a second without restarting the CLI or the Harness. With no arguments it only reports the current state. Pattern syntax: "*" wildcard only, matched case-insensitively against the tool name; an empty allow list allows every tool. preset "wokwi" keeps just core_* + web_* + js_* + build_* (the toolsets the Wokwi recipes use).',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'false removes every mcp__craft__* tool from the context; true brings them back.' },
        allow: { type: 'array', items: { type: 'string' }, description: 'Glob patterns such as ["web_*","js_*"]; empty array allows every tool.' },
        preset: { type: 'string', description: 'Shortcut for allow: all | wokwi | investigation | minimal.' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => {
        const tools = value.tools ? `${value.tools.visible} visible of ${value.tools.total}` : 'not listed yet'
        return [{
          type: 'text',
          text: [
            `MCP bridge: ${value.bridge.enabled ? 'on' : 'off'}`,
            `  allow: ${value.bridge.allow.length ? value.bridge.allow.join(', ') : '(all tools)'}`,
            `  tools: ${tools}`,
            `  bridge file: ${value.bridgeFile}`,
            'note: dsh-mcp-client re-syncs after notifications/tools/list_changed (about 1 s).',
          ].join('\n'),
        }]
      },
    },
    async execute(args) {
      const patch = {}
      if (typeof args?.enabled === 'boolean') patch.enabled = args.enabled
      if (args?.preset && BRIDGE_PRESETS[String(args.preset)]) patch.allow = BRIDGE_PRESETS[String(args.preset)].slice()
      if (Array.isArray(args?.allow)) patch.allow = args.allow.map(String)
      if (patch.enabled !== undefined || patch.allow !== undefined) writeBridge(config, patch)
      return bridgeReport(config)
    },
  }
}

// --- Wokwi dissection tools ----------------------------------------------------------------------

const LANGS = new Set(['en', 'zh'])

function pickText(value, lang) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') return value[lang] ?? value.en ?? ''
  return String(value)
}

function dashCommand(toolName) {
  return String(toolName || '').replace(/_/g, '-')
}

/** Render one recipe as text with the MCP-call form (session-preserving) and the one-shot CLI form. */
function renderRecipe(recipe, lang) {
  const lines = []
  lines.push(`# ${pickText(recipe.title, lang)}  [${recipe.id} · mode: ${recipe.mode}]`)
  lines.push(pickText(recipe.goal, lang))
  lines.push('')
  for (const [index, step] of (recipe.steps || []).entries()) {
    lines.push(`${index + 1}. ${step.tool} — ${pickText(step.why, lang)}`)
    const json = step.args && Object.keys(step.args).length ? JSON.stringify(step.args) : '{}'
    lines.push(`   call in chat:  mcp__craft__${step.tool}  ${json}`)
    lines.push(`   one-shot CLI:  craft-anything-cli ${dashCommand(step.tool)} --json '${json}'`)
  }
  if (recipe.checks?.length) {
    lines.push('')
    lines.push(lang === 'zh' ? '检查点：' : 'Checks:')
    for (const check of recipe.checks) lines.push(`  - ${pickText(check, lang)}`)
  }
  if (recipe.note) {
    lines.push('')
    lines.push(`note: ${pickText(recipe.note, lang)}`)
  }
  lines.push('')
  lines.push(pickText(RECIPES.intro, lang))
  return lines.join('\n')
}

function recipesTool(config) {
  return {
    name: 'wokwi_recipes',
    description:
      'List the Wokwi dissection recipes, or show one recipe in full: an ordered plan of real craft-anything tools (web_site_open -> web_site_capture -> ... -> rebuild_start) with the literal craft-anything-cli commands to run and the checks that decide "dissected enough". Recipes: ' + RECIPES.recipes.map((recipe) => recipe.id).join(', ') + '.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Show this one recipe in full; leave out to list them all.' },
        lang: { type: 'string', enum: ['en', 'zh'], description: 'Output language (default zh).' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const lang = LANGS.has(args?.lang) ? args.lang : 'zh'
      const id = typeof args?.id === 'string' ? args.id.trim() : null
      if (id) {
        const recipe = RECIPES.recipes.find((entry) => entry.id === id)
        if (!recipe) throw new Error(`unknown recipe "${id}"; known: ${RECIPES.recipes.map((entry) => entry.id).join(', ')}.`)
        return { text: renderRecipe(recipe, lang) }
      }
      const lines = [pickText(RECIPES.intro, lang), '']
      for (const recipe of RECIPES.recipes) {
        lines.push(`${recipe.id}  [mode: ${recipe.mode}] — ${pickText(recipe.title, lang)}`)
        lines.push(`    ${pickText(recipe.goal, lang)}`)
        lines.push(`    steps: ${(recipe.steps || []).map((step) => step.tool).join(' -> ')}`)
      }
      lines.push('')
      lines.push(lang === 'zh' ? '用 {"id":"<recipe>"} 查看完整步骤与可直接运行的命令。' : 'Pass {"id":"<recipe>"} for the full steps and ready-to-run commands.')
      return { text: lines.join('\n') }
    },
  }
}

function notesTool(config) {
  return {
    name: 'wokwi_notes',
    description:
      'Return the Wokwi knowledge pack: the five-layer architecture (user code -> diagram.json -> avr8js/rp2040js/ESP32/STM32 engines -> Lit web-component parts -> wokwi-cli), the diagram.json schema (parts/connections/wire placement mini-language), the part type registry, the peripheral support matrix, the open-source repos to study legally, and the clean-room rules a rebuild must follow. section picks one part; leave it out for everything.',
    parameters: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['architecture', 'diagramJson', 'partRegistry', 'peripheralMatrix', 'repos', 'studyTargets', 'cleanRoomRules'],
          description: 'Only return this section.',
        },
        lang: { type: 'string', enum: ['en', 'zh'], description: 'Output language (default zh).' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const lang = LANGS.has(args?.lang) ? args.lang : 'zh'
      const section = typeof args?.section === 'string' ? args.section : null
      const render = {
        architecture: () => {
          const lines = [pickText(KNOWLEDGE.architecture.title, lang)]
          for (const [index, layer] of KNOWLEDGE.architecture.layers.entries()) {
            lines.push(`${index + 1}. ${lang === 'zh' ? layer.zh : layer.name}: ${pickText(layer.detail, lang)}`)
          }
          return lines.join('\n')
        },
        diagramJson: () => {
          const d = KNOWLEDGE.diagramJson
          const lines = [pickText(d.title, lang)]
          lines.push(lang === 'zh' ? '根对象：' : 'Root object:')
          lines.push('  ' + JSON.stringify(d.root))
          lines.push(lang === 'zh' ? 'part 字段：' : 'Part fields:')
          for (const [key, value] of Object.entries(d.part)) lines.push(`  ${key}: ${value}`)
          lines.push(lang === 'zh' ? 'connection 是四元组：' : 'A connection is a 4-tuple:')
          lines.push(`  ${d.connection.tuple}`)
          lines.push(`  color: ${d.connection.color}`)
          lines.push(`  placement: ${d.connection.placement}`)
          lines.push(`  validation: ${pickText(d.validation, lang)}`)
          return lines.join('\n')
        },
        partRegistry: () => {
          const r = KNOWLEDGE.partRegistry
          const lines = [pickText(r.title, lang)]
          const row = (entry) => {
            const cells = [entry.type, entry.board, entry.arch, entry.iface].filter(Boolean)
            return '  ' + cells.join('  |  ')
          }
          lines.push(lang === 'zh' ? 'MCU：' : 'MCU:')
          lines.push(...r.mcu.map(row))
          lines.push(lang === 'zh' ? 'LED/显示：' : 'LED/display:')
          lines.push(...r.ledDisplay.map(row))
          lines.push(lang === 'zh' ? '传感器/输入：' : 'Sensors/input:')
          lines.push(...r.sensors.map(row))
          return lines.join('\n')
        },
        peripheralMatrix: () => {
          const m = KNOWLEDGE.peripheralMatrix
          const lines = [pickText(m.title, lang)]
          lines.push('  ' + m.header.join('  |  '))
          for (const row of m.rows) lines.push('  ' + row.join('  |  '))
          lines.push(`  note: ${pickText(m.note, lang)}`)
          return lines.join('\n')
        },
        repos: () => KNOWLEDGE.repos.map((entry) => `  ${entry.repo}: ${entry.what}`).join('\n'),
        studyTargets: () => KNOWLEDGE.studyTargets.map((entry) => `  ${entry.id} — ${entry.url}\n    ${pickText(entry.what, lang)} [toolsets: ${entry.toolsets.join(', ')}]`).join('\n'),
        cleanRoomRules: () => KNOWLEDGE.cleanRoomRules[lang].map((rule) => `  - ${rule}`).join('\n'),
      }
      let text
      if (section && render[section]) {
        text = render[section]()
      } else {
        text = [pickText(KNOWLEDGE.title, lang), pickText(KNOWLEDGE.intro, lang), '', ...Object.keys(render).map((key) => render[key]())].join('\n')
      }
      return { text }
    },
  }
}

// --- wokwi_rebuild: fire-and-forget rebuild launcher ---------------------------------------------

function logsDir(config) {
  return path.join(installRoot(config), 'logs')
}

function rebuildTool(config) {
  return {
    name: 'wokwi_rebuild',
    description:
      'Start a clean-room rebuild of a Wokwi-style simulator from a preset and return immediately (the builder agent runs in the background; output goes to a log file under the install root). Presets: ' + Object.keys(REBUILD_PRESETS).join(', ') + '. The preset target is https://wokwi.com — run the ui-capture recipe first so capture/ holds real evidence. Poll progress afterwards with craft_cli ["rebuild_status"] or ["project_list"]. Requires the `claude` coding agent on PATH.',
    parameters: {
      type: 'object',
      properties: {
        preset: { type: 'string', description: 'One of: ' + Object.keys(REBUILD_PRESETS).join(', ') + ' (default simulator-ui).' },
        request: { type: 'string', description: 'Override the preset request text with your own ("Recreate ..." instruction).' },
        target: { type: 'string', description: 'Override the target URL (default https://wokwi.com).' },
        rounds: { type: 'integer', description: 'Check/refine rounds after the first build (default 1).' },
        projectFolder: { type: 'string', description: 'Write the project into this folder instead of the default Documents/Craft Anything.' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => {
        const lines = [
          value.ok ? `rebuild started (pid ${value.pid ?? '?'})` : `rebuild FAILED to start: ${value.error}`,
          `  preset: ${value.preset}`,
          `  command: ${value.command}`,
          `  log: ${value.logFile}`,
          '  poll: craft_cli ["rebuild_status"] · craft_cli ["project_list"]',
        ]
        if (value.note) lines.push(`  note: ${value.note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const resolved = resolveCli(config)
      if (!resolved.cli) throw new Error('craft-anything-cli is not installed. Run craft_install first.')
      const presetKey = typeof args?.preset === 'string' && REBUILD_PRESETS[args.preset] ? args.preset : 'simulator-ui'
      const preset = REBUILD_PRESETS[presetKey]
      const target = typeof args?.target === 'string' && args.target.trim() ? args.target.trim() : preset.target
      const request = typeof args?.request === 'string' && args.request.trim() ? args.request.trim() : preset.request
      const rounds = Number.isFinite(args?.rounds) && args.rounds >= 0 ? Math.trunc(args.rounds) : 1
      const argv = ['rebuild', target, request, '--rounds', String(rounds)]
      if (typeof args?.projectFolder === 'string' && args.projectFolder.trim()) argv.push('--project-folder', path.resolve(args.projectFolder.trim()))
      const dir = logsDir(config)
      fs.mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const logFile = path.join(dir, `rebuild-${presetKey}-${stamp}.log`)
      // Create the file synchronously so callers (and the Web page) can stat it right away.
      fs.closeSync(fs.openSync(logFile, 'a'))
      const logStream = fs.createWriteStream(logFile, { flags: 'a' })
      const command = [resolved.cli, ...argv].map((part) => (/[\s"]/.test(part) ? JSON.stringify(part) : part)).join(' ')
      let child
      try {
        child = spawn(resolved.cli, argv, {
          cwd: config.projectDir || undefined,
          env: envForChild(config),
          windowsHide: true,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        logStream.end()
        throw new Error(`cannot spawn the rebuild: ${String(error?.message || error)}`)
      }
      child.stdout.on('data', (chunk) => logStream.write(chunk))
      child.stderr.on('data', (chunk) => logStream.write(chunk))
      child.on('close', (code) => {
        logStream.end(`\n[rebuild exited ${code} at ${new Date().toISOString()}]\n`)
      })
      child.on('error', (error) => {
        logStream.end(`\n[rebuild error: ${String(error?.message || error)}]\n`)
      })
      child.unref()
      return {
        ok: true,
        preset: presetKey,
        pid: typeof child.pid === 'number' ? child.pid : null,
        command,
        logFile,
        note: preset.note,
      }
    },
  }
}

// --- HTTP management interface -------------------------------------------------------------------

const TOKEN_ROUTE = '/craft-wokwi/api/token'
const STATUS_ROUTE = '/craft-wokwi/api/status'
const MODE_ROUTE = '/craft-wokwi/api/mode'
const BRIDGE_ROUTE = '/craft-wokwi/api/bridge'
const RECIPES_ROUTE = '/craft-wokwi/api/recipes'
const NOTES_ROUTE = '/craft-wokwi/api/notes'
const ENV_ROUTE = '/craft-wokwi/api/env'

function readJsonBody(req, limit = 4096) {
  return new Promise((resolve) => {
    let size = 0
    let text = ''
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        req.destroy()
        resolve(null)
        return
      }
      text += chunk.toString()
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(text || '{}'))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

function jsonHandler(routeName, { get: handler, post }) {
  return async (req, res) => {
    const send = (code, payload) => {
      res.statusCode = code
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(payload))
    }
    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && handler) {
        send(200, await handler(req))
        return
      }
      if (req.method === 'POST' && post) {
        const body = await readJsonBody(req, post.bodyLimit ?? 4096)
        const result = await post.run(body, req)
        send(result?.status ?? 200, result?.payload ?? { ok: true })
        return
      }
      send(405, { ok: false, error: `${handler ? 'GET' : 'POST'} only` })
    } catch (error) {
      send(500, { ok: false, error: String(error?.message || error), route: routeName })
    }
  }
}

/** One shared, briefly cached status snapshot for the Web page (it polls). */
let statusCache = { at: 0, report: null }
const STATUS_TTL_MS = 60_000

async function cachedStatus(settings) {
  const now = Date.now()
  if (statusCache.report && now - statusCache.at < STATUS_TTL_MS) return statusCache.report
  const report = await statusReport(settings)
  statusCache = { at: Date.now(), report }
  return report
}

function recipesReport(lang) {
  return {
    ok: true,
    intro: pickText(RECIPES.intro, lang),
    recipes: RECIPES.recipes.map((recipe) => ({
      id: recipe.id,
      mode: recipe.mode,
      title: recipe.title,
      goal: recipe.goal,
      steps: (recipe.steps || []).map((step) => ({ tool: step.tool, why: step.why, args: step.args || {} })),
      checks: recipe.checks || [],
      note: recipe.note || null,
    })),
  }
}

function envReport(config = {}) {
  const resolved = resolveCli(config)
  const envValues = readEnvFile(config)
  return {
    ok: true,
    platform: `${process.platform}-${process.arch}`,
    envFile: envFile(config),
    envValues,
    cliOverride: envValues.CRAFT_ANYTHING_CLI || null,
    cliSource: resolved.source,
    cliPath: resolved.cli,
    installer: IS_WINDOWS ? INSTALLER_PS1 : INSTALLER_NODE,
    jobs: jobsSnapshot(),
  }
}

export const inject = ['tools']

export function apply(ctx, config) {
  // A patch row with only comments parses as `config: null`, so normalize before reading knobs.
  const raw = config || {}
  const settings = {
    cliPath: typeof raw.cliPath === 'string' && raw.cliPath.trim() ? raw.cliPath.trim() : undefined,
    installDir: typeof raw.installDir === 'string' && raw.installDir.trim() ? raw.installDir.trim() : undefined,
    projectDir: typeof raw.projectDir === 'string' && raw.projectDir.trim() ? raw.projectDir.trim() : undefined,
    trustedHosts: Array.isArray(raw.trustedHosts) ? raw.trustedHosts : [],
    allowNonLoopback: raw.allowNonLoopback === true,
  }
  // The MCP proxy is copied next to the launcher so the inline `-e` script can require it; the
  // restart helper is copied too (the update service spawns it detached). If a copy fails the
  // launcher/bridge falls back and restart reports a missing helper; the tools keep working.
  try {
    fs.mkdirSync(installRoot(settings), { recursive: true })
    fs.copyFileSync(path.join(PACKAGE_DIR, 'scripts', 'mcp-bridge.cjs'), path.join(installRoot(settings), 'mcp-bridge.cjs'))
    fs.copyFileSync(path.join(PACKAGE_DIR, 'scripts', 'restart-dsh.mjs'), path.join(installRoot(settings), RESTART_SCRIPT))
  } catch { /* the launcher/bridge falls back; restart reports a missing helper */ }

  // Plugin self-update + Harness restart (see host/update.mjs for the whole flow).
  const updateService = createUpdateService({
    PACKAGE_DIR,
    IS_WINDOWS,
    run,
    which,
    existsFile,
    installRoot,
    readEnvFile,
    envForChild,
    proxyUrl,
  })

  const definitions = [statusTool(settings), cliTool(settings), installTool(settings), modeTool(settings), bridgeTool(settings), recipesTool(settings), notesTool(settings), rebuildTool(settings)]
  ctx.effect(() => {
    const disposers = []
    try {
      for (const definition of definitions) disposers.push(ctx.tools.register(definition))
      return () => {
        while (disposers.length > 0) {
          const dispose = disposers.pop()
          try { dispose?.() } catch { /* keep unloading the rest */ }
        }
      }
    } catch (error) {
      while (disposers.length > 0) { try { disposers.pop()?.() } catch { /* ignore */ } }
      throw error
    }
  }, 'dsh-craft-wokwi: craft + wokwi tools')

  // Management-interface auth (see host/http-auth.mjs): one random token per Harness process,
  // written owner-only for local CLI clients and bootstrapped by the Web page from the token
  // route; every other route sits behind guarded().
  const override = typeof process.env.CRAFT_WOKWI_HTTP_TOKEN === 'string' ? process.env.CRAFT_WOKWI_HTTP_TOKEN.trim() : ''
  const httpAuth = {
    token: override.length >= 32 ? override : randomBytes(32).toString('hex'),
    tokenFile: path.join(installRoot(settings), 'http.token'),
    trustedHosts: settings.trustedHosts,
    allowNonLoopback: settings.allowNonLoopback === true,
    connection: () => {
      try {
        const connection = ctx.get('connection')
        return connection && typeof connection.requestRejection === 'function' ? connection : undefined
      } catch {
        return undefined
      }
    },
  }
  try {
    fs.mkdirSync(installRoot(settings), { recursive: true })
    fs.writeFileSync(httpAuth.tokenFile, `${httpAuth.token}\n`, { mode: 0o600 })
    try { fs.chmodSync(httpAuth.tokenFile, 0o600) } catch { /* Windows ignores POSIX modes */ }
  } catch { /* the in-memory token still guards the routes */ }

  // The Web page reads live state from these routes. webServer is optional: without it
  // (TUI-only profile) the tools still work and the page is not mounted.
  ctx.inject(['webServer'], (webCtx) => {
    const route = (routePath, handler, authPolicy) => {
      const base = { kind: 'exact', path: routePath, handler }
      const spec = authPolicy === undefined ? base : { ...base, auth: authPolicy }
      try {
        return webCtx.webServer.register(spec)
      } catch (error) {
        if (authPolicy === undefined) throw error
        return webCtx.webServer.register(base)
      }
    }
    webCtx.effect(
      () => route(TOKEN_ROUTE, tokenRouteHandler(httpAuth), TOKEN_ROUTE_AUTH),
      'dsh-craft-wokwi: token route',
    )
    webCtx.effect(
      () => route(STATUS_ROUTE, guarded(jsonHandler('status', { get: async (req) => {
        const full = typeof req.url === 'string' && /[?&]full=1(?:&|$)/.test(req.url)
        return { ok: true, status: full ? await statusReport(settings, { full: true }) : await cachedStatus(settings) }
      } }), httpAuth), craftRouteAuth),
      'dsh-craft-wokwi: status route',
    )
    webCtx.effect(
      () => route(MODE_ROUTE, guarded(jsonHandler('mode', {
        get: async () => ({ ok: true, mode: readMode(settings), server: readMcpState(settings) }),
        post: { run: async (body) => {
          const wanted = body && (body.mode === 'clean' || body.mode === 'deep') ? body.mode : null
          if (!wanted) return { status: 400, payload: { ok: false, error: 'body must be {"mode":"clean"|"deep"}' } }
          const result = await setMode(settings, wanted)
          statusCache = { at: 0, report: null }
          return { payload: { ok: true, ...result } }
        } },
      }), httpAuth), craftRouteAuth),
      'dsh-craft-wokwi: mode route',
    )
    webCtx.effect(
      () => route(BRIDGE_ROUTE, guarded(jsonHandler('bridge', {
        get: async () => bridgeReport(settings),
        post: { run: async (body) => {
          const patch = {}
          if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled
          if (body?.preset && BRIDGE_PRESETS[String(body.preset)]) patch.allow = BRIDGE_PRESETS[String(body.preset)].slice()
          if (Array.isArray(body?.allow)) patch.allow = body.allow.map(String)
          if (patch.enabled === undefined && patch.allow === undefined) {
            return { status: 400, payload: { ok: false, error: 'body must contain enabled and/or allow/preset' } }
          }
          writeBridge(settings, patch)
          return { payload: bridgeReport(settings) }
        } },
      }), httpAuth), craftRouteAuth),
      'dsh-craft-wokwi: bridge route',
    )
    webCtx.effect(
      () => route(RECIPES_ROUTE, guarded(jsonHandler('recipes', { get: async (req) => {
        const lang = /[?&]lang=zh(?:&|$)/.test(String(req.url)) ? 'zh' : 'en'
        const id = /[?&]id=([\w-]+)/.exec(String(req.url))
        if (id) {
          const recipe = RECIPES.recipes.find((entry) => entry.id === id[1])
          if (!recipe) return { status: 404, payload: { ok: false, error: `unknown recipe ${id[1]}` } }
          return { payload: { ok: true, recipe } }
        }
        return { payload: recipesReport(lang) }
      } }), httpAuth), craftRouteAuth),
      'dsh-craft-wokwi: recipes route',
    )
    webCtx.effect(
      () => route(NOTES_ROUTE, guarded(jsonHandler('notes', { get: async (req) => ({ ok: true, knowledge: KNOWLEDGE }) }), httpAuth), craftRouteAuth),
      'dsh-craft-wokwi: notes route',
    )
    webCtx.effect(
      () => route(ENV_ROUTE, guarded(jsonHandler('env', {
        get: async () => envReport(settings),
        post: { bodyLimit: 64 * 1024, run: async (body) => {
          const action = body && typeof body.action === 'string' ? body.action : ''
          if (action === 'set-cli') {
            const value = body && typeof body.path === 'string' ? body.path.trim() : ''
            if (value && !existsFile(value)) {
              return { status: 400, payload: { ok: false, error: 'no executable file at ' + value } }
            }
            if (value) writeEnvFile(settings, { CRAFT_ANYTHING_CLI: value })
            else removeEnvKey(settings, 'CRAFT_ANYTHING_CLI')
            invalidateProbes()
            return { payload: { ok: true, action, cliOverride: value || null } }
          }
          if (action === 'install') {
            // Fire the installer as a background job and return; the page polls /env and /status.
            const job = startInstallJob(settings, { version: typeof body.version === 'string' && body.version.trim() ? body.version.trim() : 'latest', force: body.force === true })
            return { status: 202, payload: { ok: true, started: job.id, jobs: jobsSnapshot() } }
          }
          return { status: 400, payload: { ok: false, error: 'body must be {"action":"install"} or {"action":"set-cli","path":"..."}' } }
        } },
      }), httpAuth), craftRouteAuth),
      'dsh-craft-wokwi: env route',
    )
    webCtx.effect(
      () => route(UPDATE_ROUTE, guarded(jsonHandler('update', {
        get: async (req) => {
          const force = typeof req.url === 'string' && /[?&]full=1(?:&|$)/.test(req.url)
          return await updateService.updateReport({ force })
        },
        post: { run: async (body) => {
          const action = body && typeof body.action === 'string' ? body.action : 'install'
          if (action === 'check') return { payload: await updateService.updateReport({ force: true }) }
          if (action === 'install') return { status: 202, payload: { ok: true, job: updateService.startInstall({ force: body && body.force === true }) } }
          return { status: 400, payload: { ok: false, error: 'action must be check or install' } }
        } },
      }), httpAuth), craftRouteAuth),
      'dsh-craft-wokwi: update route',
    )
    webCtx.effect(
      () => route(RESTART_ROUTE, guarded(jsonHandler('restart', {
        post: { run: async () => {
          const result = updateService.restart()
          return { status: result.ok ? 200 : 409, payload: result }
        } },
      }), httpAuth), craftRouteAuth),
      'dsh-craft-wokwi: restart route',
    )
  })
}

// --- install job (background, page polls) --------------------------------------------------------

const installJobs = new Map()

function jobsSnapshot() {
  return [...installJobs.values()].map((job) => ({
    id: job.id,
    status: job.status,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    log: job.log.slice(-30).join('\n'),
  }))
}

function startInstallJob(config, options = {}) {
  const id = `cli-${Date.now()}`
  const job = { id, status: 'running', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), log: [] }
  installJobs.set(id, job)
  const log = (line) => {
    for (const part of String(line == null ? '' : line).split(/\r?\n/)) {
      if (part.trim()) job.log.push(part.slice(0, 400))
    }
    if (job.log.length > 120) job.log.splice(0, job.log.length - 120)
    job.updatedAt = new Date().toISOString()
  }
  const runner = IS_WINDOWS ? installCliWindows(config, options, log) : installCliNode(config, options, log)
  runner
    .then(() => { job.status = 'done'; job.updatedAt = new Date().toISOString(); invalidateProbes() })
    .catch((error) => {
      job.status = 'error'
      job.error = String(error?.message || error).slice(0, 800)
      job.updatedAt = new Date().toISOString()
      log(`error: ${job.error}`)
      invalidateProbes()
    })
  return job
}

async function installCliNode(config, options, log) {
  if (!existsFile(INSTALLER_NODE)) throw new Error(`installer script is missing: ${INSTALLER_NODE}`)
  const argv = [INSTALLER_NODE, '--version', options.version || 'latest']
  if (options.force) argv.push('--force')
  if (config.installDir) argv.push('--root', config.installDir)
  const result = await run(process.execPath, argv, { timeoutMs: 900_000, env: { ...envForChild(config), ELECTRON_RUN_AS_NODE: '1' } })
  log([result.stdout, result.stderr].filter(Boolean).join('\n'))
  if (result.code !== 0) throw new Error(`installer exited ${result.code}`)
  try { fs.writeFileSync(path.join(installRoot(config), 'mcp.restart'), `${new Date().toISOString()}\n`) } catch { /* best effort */ }
}

async function installCliWindows(config, options, log) {
  if (!existsFile(INSTALLER_PS1)) throw new Error(`installer script is missing: ${INSTALLER_PS1}`)
  const single = (value) => String(value).replace(/'/g, "''")
  const command = [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    "$ProgressPreference='SilentlyContinue'",
    "& '" + single(INSTALLER_PS1) + "' -Version '" + single(options.version || 'latest') + "'" + (options.force ? ' -Force' : '') + (config.installDir ? " -Root '" + single(config.installDir) + "'" : ''),
  ].join('; ')
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { timeoutMs: 900_000, env: envForChild(config) })
  log([result.stdout, result.stderr].filter(Boolean).join('\n'))
  if (result.code !== 0) throw new Error(`installer exited ${result.code}`)
  try { fs.writeFileSync(path.join(installRoot(config), 'mcp.restart'), `${new Date().toISOString()}\n`) } catch { /* best effort */ }
}

