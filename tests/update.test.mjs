// dsh-craft-wokwi — tests for host/update.mjs outside the Harness.
// Pure functions (versions, repo derivation) + profile discovery against a fake DSH_HOME.
// Read-only: it never calls startInstall / restart. Run: node tests/update.test.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseVersion, compareVersions, repoOf, createUpdateService } from '../host/update.mjs'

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

check('parseVersion accepts v-prefix and prerelease, rejects junk', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, pre: [] })
  assert.deepEqual(parseVersion('v0.10.0'), { major: 0, minor: 10, patch: 0, pre: [] })
  assert.equal(parseVersion('0.1.0-rc.1').pre.join('.'), 'rc.1')
  assert.equal(parseVersion('abc'), null)
  assert.equal(parseVersion('1.2'), null)
  assert.equal(parseVersion(''), null)
  assert.equal(parseVersion(null), null)
})

check('compareVersions orders semver incl. prerelease rules', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('0.2.0', '0.1.9'), 1)
  assert.equal(compareVersions('0.9.0', '0.10.0'), -1, 'numeric compare, not string compare')
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1)
  assert.equal(compareVersions('1.0.0-rc.2', '1.0.0-rc.1'), 1)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0-rc.1'), 0)
  assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1, 'semver: numeric ids have LOWER precedence than alphanumeric')
  assert.equal(compareVersions('x', '1.0.0'), null)
})

check('repoOf derives owner/repo from package.json with env override', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'))
  assert.match(repoOf(pkg, {}), /^[^/]+\/dsh-craft-wokwi$/)
  assert.equal(repoOf(pkg, { CRAFT_WOKWI_REPO: 'someone/else' }), 'someone/else')
  assert.equal(repoOf({ repository: { url: 'git+https://github.com/a/b.git' } }, {}), 'a/b')
  assert.equal(repoOf({ repository: { url: 'git@github.com:c/d.git' } }, {}), 'c/d')
  assert.equal(repoOf({}, {}), null)
  assert.equal(repoOf({ repository: { url: 'https://gitlab.com/x/y' } }, {}), null)
})

check('createUpdateService: findProfile honours DSH_HOME and DSH_PROFILE', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cw-profiles-'))
  try {
    // two profiles depending on the plugin, plus an unrelated one
    for (const [name, deps] of [
      ['alpha', { 'dsh-craft-wokwi': 'github:example/dsh-craft-wokwi#v0.1.0' }],
      ['beta', { 'dsh-craft-wokwi': 'link:/dev/copy' }],
      ['other', { 'something-else': '^1.0.0' }],
    ]) {
      const dir = path.join(home, 'profiles', name)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }))
    }
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cw-root-'))
    const service = createUpdateService({
      PACKAGE_DIR,
      IS_WINDOWS: process.platform === 'win32',
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      which: () => null,
      existsFile: () => false,
      installRoot: () => scratch,
      readEnvFile: () => ({}),
      envForChild: () => ({ ...process.env }),
      proxyUrl: () => '',
    })
    const alpha = service.findProfile({ dshHome: home })
    assert.equal(alpha.profile, 'alpha')
    assert.equal(alpha.spec, 'github:example/dsh-craft-wokwi#v0.1.0')
    assert.deepEqual(alpha.profiles.sort(), ['alpha', 'beta'])
    const beta = service.findProfile({ dshHome: home, preferred: 'beta' })
    assert.equal(beta.profile, 'beta')
    assert.equal(beta.devCopyIndirect ?? beta.spec, 'link:/dev/copy')
    const none = service.findProfile({ dshHome: path.join(home, 'empty') })
    assert.equal(none.profile, null)
    assert.deepEqual(none.profiles, [])
    // service-level accessors
    assert.equal(service.pluginVersion(), JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8')).version)
    assert.match(service.repo(), /^[^/]+\/dsh-craft-wokwi$/)
    assert.equal(typeof service.updateReport, 'function')
    assert.equal(typeof service.restart, 'function')
    fs.rmSync(scratch, { recursive: true, force: true })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

console.log('')
if (failures.length > 0) {
  console.log(`${failures.length} update test(s) failed`)
  process.exit(1)
}
console.log('all update module tests passed')
