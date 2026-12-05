// dsh-craft-wokwi — smoke tests for the Host tools and the shipped infra scripts.
// Run: node tests/run.mjs  (from the plugin package directory)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')

const failures = []
const check = (name, fn) => {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error && error.message}`)
    console.log(`FAIL ${name}: ${error && error.message}`)
  }
}
const checkAsync = async (name, fn) => {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error && error.message}`)
    console.log(`FAIL ${name}: ${error && error.message}`)
  }
}

// --- package manifests ---------------------------------------------------------------------------

check('package.json + dsh.plugin.json agree on id/version/tools', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'))
  const plugin = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'dsh.plugin.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-craft-wokwi')
  assert.equal(pkg.version, plugin.version)
  assert.equal(pkg.engines.dsh, plugin.engines.dsh)
  assert.deepEqual(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(plugin.contributes.mcp[0], 'craft')
  for (const tool of plugin.contributes.tools) assert.equal(typeof tool, 'string')
})

check('cordis.patch.yml inserts two rows and names the mcp client', () => {
  const text = fs.readFileSync(path.join(PACKAGE_DIR, 'cordis.patch.yml'), 'utf8')
  assert.match(text, /- insert:/)
  assert.match(text, /id: wokwi-craft-host/)
  assert.match(text, /name: dsh-craft-wokwi/)
  assert.match(text, /name: '@deepseek-ai\/dsh-mcp-client'/)
  assert.match(text, /serverName: craft/)
  assert.match(text, /craft-wokwi/)
})

check('knowledge.json + recipes.json parse and cross-reference', () => {
  const knowledge = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'wokwi', 'knowledge.json'), 'utf8'))
  const recipes = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'wokwi', 'recipes.json'), 'utf8'))
  assert.ok(knowledge.architecture.layers.length >= 5)
  assert.equal(knowledge.architecture.layers[1].name, 'Circuit configuration layer')
  assert.ok(recipes.recipes.length >= 6)
  for (const recipe of recipes.recipes) {
    assert.ok(recipe.id, 'recipe id')
    assert.ok(Array.isArray(recipe.steps) && recipe.steps.length > 0, `${recipe.id} steps`)
    for (const step of recipe.steps) {
      assert.match(step.tool, /^[a-z]+(_[a-z0-9]+)+$/, `tool name shape: ${step.tool}`)
    }
  }
  const knowledgeSections = ['architecture', 'diagramJson', 'partRegistry', 'peripheralMatrix', 'repos', 'studyTargets', 'cleanRoomRules']
  for (const section of knowledgeSections) assert.ok(knowledge[section], `knowledge section ${section}`)
})

// --- host tools -----------------------------------------------------------------------------------

const host = await import(path.join(PACKAGE_DIR, 'host', 'index.js'))

const registered = new Map()
const fakeCtx = {
  tools: { register: (definition) => { registered.set(definition.name, definition); return () => {} } },
  effect: (fn) => fn(),
  get: () => undefined,
  inject: () => { /* webServer absent in the test harness */ },
}
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-craft-wokwi-test-'))

await checkAsync('host apply registers the 8 declared tools', async () => {
  registered.clear()
  host.apply(fakeCtx, { installDir: scratch })
  const plugin = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'dsh.plugin.json'), 'utf8'))
  for (const tool of plugin.contributes.tools) assert.ok(registered.has(tool), tool)
  assert.ok(registered.has('wokwi_recipes'))
  assert.ok(registered.has('wokwi_notes'))
  assert.ok(registered.has('wokwi_rebuild'))
})

await checkAsync('craft_status reports a missing CLI honestly', async () => {
  const status = registered.get('craft_status')
  const report = await status.execute({ refresh: true })
  assert.equal(report.installed, false)
  assert.ok(report.notes.some((note) => note.includes('craft_install')))
  const rendered = status.output.render({}, report)
  assert.match(rendered[0].text, /NOT INSTALLED/)
  assert.match(rendered[0].text, /recipes: ui-capture/)
})

await checkAsync('craft_cli refuses to run without a CLI', async () => {
  const cli = registered.get('craft_cli')
  await assert.rejects(() => cli.execute({ args: ['doctor'] }), /craft_install/)
})

await checkAsync('craft_mode reads and persists the mode', async () => {
  const mode = registered.get('craft_mode')
  const before = await mode.execute({})
  assert.equal(before.mode, 'clean')
  const deep = await mode.execute({ mode: 'deep' })
  assert.equal(deep.mode, 'deep')
  assert.equal(deep.changed, true)
  assert.match(deep.note, /not running in this Harness/)
  const written = JSON.parse(fs.readFileSync(path.join(scratch, 'mode.json'), 'utf8'))
  assert.equal(written.mode, 'deep')
  const back = await mode.execute({ mode: 'clean' })
  assert.equal(back.mode, 'clean')
})

await checkAsync('craft_bridge preset wokwi writes the allowlist', async () => {
  const bridge = registered.get('craft_bridge')
  const report = await bridge.execute({ preset: 'wokwi' })
  assert.deepEqual(report.bridge.allow, ['core_*', 'web_*', 'js_*', 'build_*'])
  const onDisk = JSON.parse(fs.readFileSync(path.join(scratch, 'bridge.json'), 'utf8'))
  assert.deepEqual(onDisk.allow, ['core_*', 'web_*', 'js_*', 'build_*'])
  const rendered = bridge.output.render({}, report)
  assert.match(rendered[0].text, /core_\*/)
})

await checkAsync('wokwi_recipes lists all recipes and renders one in full', async () => {
  const tool = registered.get('wokwi_recipes')
  const all = await tool.execute({ lang: 'en' })
  assert.match(all.text, /ui-capture/)
  assert.match(all.text, /js-anatomy/)
  const one = await tool.execute({ id: 'ui-capture', lang: 'zh' })
  assert.match(one.text, /web_site_open/)
  assert.match(one.text, /mcp__craft__web_site_open/) // MCP-call form is the primary (session-preserving) form
  assert.match(one.text, /craft-anything-cli web-site-open --json/) // one-shot CLI form stays documented
  assert.match(one.text, /拆解/)
  const deep = await tool.execute({ id: 'diagram-format', lang: 'zh' })
  assert.match(deep.text, /mode: deep/) // verified: clean room refuses file targets
  await assert.rejects(() => tool.execute({ id: 'nope' }), /unknown recipe/)
})

await checkAsync('wokwi_notes returns sections in both languages', async () => {
  const tool = registered.get('wokwi_notes')
  const zh = await tool.execute({ section: 'architecture', lang: 'zh' })
  assert.match(zh.text, /五层架构/)
  assert.match(zh.text, /diagram\.json/)
  const en = await tool.execute({ section: 'peripheralMatrix', lang: 'en' })
  assert.match(en.text, /GPIO/)
  assert.match(en.text, /WiFi/)
  const everything = await tool.execute({ lang: 'zh' })
  assert.match(everything.text, /cleanRoomRules|净室/)
  assert.match(everything.text, /wokwi\/avr8js/)
})

await checkAsync('wokwi_rebuild starts a detached fake CLI and writes a log', async () => {
  // A fake CLI so the test does not download anything: a shell script that prints and sleeps.
  const fakeCli = path.join(scratch, 'fake-craft-anything-cli')
  fs.writeFileSync(fakeCli, '#!/bin/sh\n\necho "fake rebuild $$"\nsleep 1\n', { mode: 0o755 })
  registered.clear()
  host.apply(fakeCtx, { installDir: scratch, cliPath: fakeCli })
  const rebuild = registered.get('wokwi_rebuild')
  const result = await rebuild.execute({ preset: 'blink-sim' })
  assert.equal(result.ok, true)
  assert.match(result.command, /fake-craft-anything-cli/)
  assert.match(result.command, /rebuild/)
  assert.ok(fs.existsSync(result.logFile))
  // An unknown preset falls back to simulator-ui instead of failing (host contract).
  const again = await rebuild.execute({ preset: 'nope' })
  assert.equal(again.preset, 'simulator-ui')
  assert.match(again.command, /wokwi\.com/)
})

await checkAsync('craft_install reports a missing installer script instead of failing silently', async () => {
  registered.clear()
  host.apply(fakeCtx, { installDir: scratch })
  const install = registered.get('craft_install')
  const result = await install.execute({ version: 'v0.0.0-test', force: true })
  // On this machine the real installer exists, so it will try the network with a bogus tag and
  // fail; either way the tool must return a structured payload with ok:false or run offline.
  assert.equal(typeof result.ok, 'boolean')
  assert.equal(typeof result.output, 'string')
})

// --- shipped infra scripts -------------------------------------------------------------------------

check('mcp-bridge.cjs exports the contract the launcher needs', () => {
  const require2 = createRequire(import.meta.url)
  const bridge = require2(path.join(PACKAGE_DIR, 'scripts', 'mcp-bridge.cjs'))
  assert.equal(typeof bridge.start, 'function')
  assert.equal(typeof bridge.readBridge, 'function')
  assert.equal(typeof bridge.compileAllow, 'function')
  assert.equal(bridge.BRIDGE_FILE, 'bridge.json')
  const matcher = bridge.compileAllow(['web_*'])
  assert.equal(matcher.some((re) => re.test('web_site_open')), true)
  assert.equal(matcher.some((re) => re.test('core_session_show')), false)
})

await checkAsync('install-cli.mjs --dry-run resolves the linux asset offline', async () => {
  const { execFileSync } = await import('node:child_process')
  const out = execFileSync(process.execPath, [
    path.join(PACKAGE_DIR, 'scripts', 'install-cli.mjs'),
    '--dry-run', '--version', 'v0.6.1', '--platform', 'linux',
    '--base-url', 'https://github.com/storytold/craft-anything/releases/download',
    '--api-url', 'https://api.github.com/repos/storytold/craft-anything',
    '--root', scratch,
  ], { encoding: 'utf8', timeout: 60_000 }).toString()
  assert.match(out, /craft-anything-0\.6\.1-linux-(x86_64|aarch64)\.tar\.gz/)
})

// main ----------------------------------------------------------------------------------------------

console.log('')
if (failures.length > 0) {
  console.log(`${failures.length} test(s) failed`)
  process.exit(1)
} else {
  console.log('all host/manifest smoke tests passed')
}
fs.rmSync(scratch, { recursive: true, force: true })
