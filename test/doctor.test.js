import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { inspectDshHome } from '../src/repair/inspect.js'
import { applyRepairs, planRepairs, removeEmptyPatchEntries, restoreRepairs } from '../src/repair/apply.js'

function fixtureHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-health-home-'))
  const profile = join(home, 'profiles', 'web')
  mkdirSync(join(profile, 'node_modules', 'dsh-broken'), { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { 'dsh-missing-dep': '1.0.0' },
    dsh: { profile: { bundles: ['dsh-missing', 'dsh-broken'] } },
  }))
  writeFileSync(join(profile, 'cordis.patch.yml'), [
    '# keep this comment',
    '- insert:',
    '    - id: example',
    '      name: example',
    '- []',
    '',
  ].join('\n'))
  return { home, profile, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

test('removeEmptyPatchEntries keeps comments and drops only empty top-level entries', () => {
  const original = '# comment\n- insert:\n    - id: a\n      name: a\n- []\n'
  const edited = removeEmptyPatchEntries(original)
  assert.match(edited, /# comment/u)
  assert.doesNotMatch(edited, /^- \[\]$/mu)
  assert.deepEqual(parseYaml(edited), [{ insert: [{ id: 'a', name: 'a' }] }])
})

test('inspectDshHome finds the Windows/WSL install failure patterns', () => {
  const fixture = fixtureHome()
  try {
    const result = inspectDshHome({ home: fixture.home, profile: 'web' })
    assert.equal(result.profile, 'web')
    const ids = result.findings.map((finding) => finding.id)
    assert.ok(ids.includes('bundle-missing'))
    assert.ok(ids.includes('package-dir-broken'))
    assert.ok(ids.includes('patch-empty-entry'))
    assert.ok(ids.includes('dependency-missing'))
    assert.ok(result.summary.error >= 1)
    assert.ok(result.summary.autoFixable >= 2)
    assert.equal(planRepairs(result.findings).auto.length, result.summary.autoFixable)
  } finally {
    fixture.cleanup()
  }
})

test('inspectDshHome reports runtime incompatibilities when a runtime is supplied', () => {
  const fixture = fixtureHome()
  try {
    const bundle = join(fixture.profile, 'node_modules', 'dsh-missing')
    mkdirSync(bundle, { recursive: true })
    writeFileSync(join(bundle, 'package.json'), JSON.stringify({
      name: 'dsh-missing', version: '1.0.0', engines: { dsh: '>=0.3.0' },
    }))
    const result = inspectDshHome({ home: fixture.home, profile: 'web', runtimeVersion: '0.2.1-rc.2' })
    assert.ok(result.findings.some((finding) => finding.id === 'plugin-incompatible'))
  } finally {
    fixture.cleanup()
  }
})

test('DSH writer locks and takeover claims never become residue, even before the PID is written (#9)', async (t) => {
  const { home, profile, cleanup } = fixtureHome()
  t.after(cleanup)
  const backup = join(profile, 'package.json.bak-test')
  writeFileSync(backup, 'old')
  const locks = new Map([
    ['package.json.lock', ''],
    ['package.json.lock.takeover-0123456789abcdef', `${process.pid}\n`],
    ['compatibility.json.lock', `${process.pid}\n`],
    ['compatibility.json.lock.takeover-fedcba9876543210', ''],
  ])
  for (const [name, data] of locks) writeFileSync(join(profile, name), data)
  const scan = () => inspectDshHome({ home, profile: 'web' }).findings.filter(f => f.id === 'residue')
  assert.deepEqual(scan().map(f => f.fix.target), [backup])
  locks.set('package.json.lock', `${process.pid}\n`)
  writeFileSync(join(profile, 'package.json.lock'), locks.get('package.json.lock'))
  const findings = scan()
  assert.deepEqual(findings.map(f => f.fix.target), [backup])
  await applyRepairs(findings, { home, dryRun: false })
  assert.equal(existsSync(backup), false)
  for (const [name, data] of locks) assert.equal(readFileSync(join(profile, name), 'utf8'), data)
})

test('repair skips writer locks in findings and restore journals from older versions', async (t) => {
  const { home, profile, cleanup } = fixtureHome()
  t.after(cleanup)
  const lock = join(profile, 'package.json.lock')
  const pid = `${process.pid}\n`
  writeFileSync(lock, pid)
  const old = [{ id: 'residue', fix: { auto: true, kind: 'quarantine', target: lock } }]
  assert.equal(planRepairs(old).auto.length, 0)
  const applied = await applyRepairs(old, { home, dryRun: false })
  assert.equal(applied.actions.length, 0)
  assert.equal(readFileSync(lock, 'utf8'), pid)

  const run = '2026-12-07T12-00-00-000Z-0123456789ab'
  const root = join(home, '.plugin-health', 'quarantine', run)
  const from = join(profile, 'compatibility.json.lock')
  const to = join(root, 'profiles', 'web', 'compatibility.json.lock')
  mkdirSync(join(root, 'profiles', 'web'), { recursive: true })
  writeFileSync(to, pid)
  writeFileSync(join(root, 'repair-log.json'), JSON.stringify({
    schemaVersion: 2, home, actions: [{ kind: 'quarantine', from, to }],
  }))
  const restored = restoreRepairs({ home, run, dryRun: false })
  assert.equal(restored.results[0].state, 'blocked')
  assert.match(restored.results[0].reason, /writer lock/u)
  assert.equal(existsSync(from), false)
  assert.equal(readFileSync(to, 'utf8'), pid)
})

test('applyRepairs is a no-op in dry-run mode', async () => {
  const fixture = fixtureHome()
  try {
    const result = inspectDshHome({ home: fixture.home, profile: 'web' })
    const applied = await applyRepairs(result.findings, { home: fixture.home, dryRun: true })
    assert.ok(applied.actions.length > 0)
    assert.ok(existsSync(join(fixture.profile, 'node_modules', 'dsh-broken')))
    assert.match(readFileSync(join(fixture.profile, 'cordis.patch.yml'), 'utf8'), /^- \[\]$/mu)
    assert.equal(existsSync(join(fixture.home, '.plugin-health')), false)
  } finally {
    fixture.cleanup()
  }
})

test('applyRepairs quarantines broken directories and rewrites the patch', async () => {
  const fixture = fixtureHome()
  try {
    const result = inspectDshHome({ home: fixture.home, profile: 'web' })
    const applied = await applyRepairs(result.findings, { home: fixture.home, dryRun: false })
    assert.ok(applied.actions.length >= 2)
    assert.equal(existsSync(join(fixture.profile, 'node_modules', 'dsh-broken')), false)
    assert.ok(existsSync(join(applied.quarantineDir, 'profiles', 'web', 'node_modules', 'dsh-broken')))
    assert.doesNotMatch(readFileSync(join(fixture.profile, 'cordis.patch.yml'), 'utf8'), /^- \[\]$/mu)
    assert.ok(existsSync(join(applied.quarantineDir, 'repair-log.json')))
    const log = JSON.parse(readFileSync(join(applied.quarantineDir, 'repair-log.json'), 'utf8'))
    assert.ok(Array.isArray(log.actions))
  } finally {
    fixture.cleanup()
  }
})

test('restore returns quarantined files and keeps edits made since the repair', async (t) => {
  const fixture = fixtureHome()
  t.after(fixture.cleanup)
  const { home, profile } = fixture
  const patch = join(profile, 'cordis.patch.yml')
  const original = readFileSync(patch, 'utf8')
  const result = inspectDshHome({ home, profile: 'web' })
  const applied = await applyRepairs(result.findings, { home, dryRun: false })
  const repaired = readFileSync(patch, 'utf8')
  const run = applied.restoreRun
  assert.ok(restoreRepairs({ home, run }).results.every(row => row.state === 'would-restore'))
  assert.equal(readFileSync(patch, 'utf8'), repaired)
  const changed = repaired + '# later edit\n'
  writeFileSync(patch, changed)
  const restored = restoreRepairs({ home, run, dryRun: false })
  assert.equal(restored.results.find(row => row.target === patch).state, 'blocked')
  assert.equal(readFileSync(patch, 'utf8'), changed)
  assert.ok(existsSync(join(profile, 'node_modules', 'dsh-broken')))
  writeFileSync(patch, repaired)
  assert.equal(restoreRepairs({ home, run, dryRun: false }).results.find(row => row.target === patch).state, 'restored')
  assert.equal(readFileSync(patch, 'utf8'), original)
})

// --- exemptions must be honoured by the scan -------------------------------------------
// A scan that ignores compatibility.json reports a plugin as broken right after the user
// rescued it. That is the "the checker lies" failure this tool exists to prevent.

function exemptFixture() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-health-exempt-'))
  const profile = join(home, 'profiles', 'desktop')
  const pluginDir = join(profile, 'node_modules', 'legacy-plugin')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dsh: { profile: { bundles: ['legacy-plugin'] } },
    dependencies: { 'legacy-plugin': '1.0.0' },
  }))
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
    name: 'legacy-plugin',
    version: '1.0.0',
    peerDependencies: { '@deepseek-ai/dsh-tools': '0.2.1-rc.2' },
  }))
  return { home, profile }
}

test('a scan reads its patch, module directory and plugin manifest once, then picks up edits on rescan', (t) => {
  const { home, profile } = exemptFixture()
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const patch = join(profile, 'cordis.patch.yml')
  const modules = join(profile, 'node_modules')
  const plugin = join(modules, 'legacy-plugin', 'package.json')
  const scan = () => inspectDshHome({ home, profile: 'desktop', runtimeVersion: '0.2.1-rc.4' })
  writeFileSync(patch, '- insert:\n    - insert:\n        - { id: first, name: legacy-plugin }\n- { id: second, name: legacy-plugin }\n')

  // Count actual filesystem calls instead of setting a timing threshold in CI.
  const reads = new Map([[patch, 0], [modules, 0], [plugin, 0]])
  for (const method of ['readFileSync', 'readdirSync']) {
    const original = fs[method]
    t.mock.method(fs, method, (path, ...args) => {
      if (reads.has(path)) reads.set(path, reads.get(path) + 1)
      return original(path, ...args)
    })
  }
  syncBuiltinESMExports()
  try {
    const result = scan()
    assert.deepEqual(result.scannedPlugins, { total: 1, thirdParty: 1 })
    assert.deepEqual(result.incompatiblePlugins.map(p => p.id), ['first'])
    for (const [path, calls] of reads) assert.equal(calls, 1, path)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }

  writeFileSync(patch, '- insert:\n    - { name: legacy-plugin, disabled: true }\n')
  assert.deepEqual(scan().incompatiblePlugins, [])
  writeFileSync(patch, '[]\n')
  writeFileSync(plugin, JSON.stringify({ name: 'legacy-plugin', version: '1.0.1' }))
  mkdirSync(join(modules, '@scope', 'dsh-new'), { recursive: true })
  const updated = scan()
  assert.deepEqual(updated.incompatiblePlugins, [])
  assert.equal(updated.scannedPlugins.total, 2)
  assert.ok(updated.findings.some(f => f.id === 'package-dir-broken' && f.title.includes('@scope/dsh-new')))
})

test('a malformed insert can reveal a package but cannot disable it or supply a rescue id', (t) => {
  const { home, profile } = exemptFixture()
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }))
  writeFileSync(join(profile, 'cordis.patch.yml'), '- insert: { name: legacy-plugin, disabled: true, id: bad }\n')
  const result = inspectDshHome({ home, profile: 'desktop', runtimeVersion: '0.2.1-rc.4' })
  assert.deepEqual(result.incompatiblePlugins.map(({ name, id }) => [name, id]), [['legacy-plugin', null]])
})

test('a recursive YAML alias does not repeat a patch entry or its compatibility check', (t) => {
  const { home, profile } = exemptFixture()
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(profile, 'cordis.patch.yml'), '- &outer\n  name: legacy-plugin\n  id: x\n  insert: [*outer]\n')
  const result = inspectDshHome({ home, profile: 'desktop', runtimeVersion: '0.2.1-rc.4' })
  assert.deepEqual(result.incompatiblePlugins.map(p => p.id), ['x'])
  assert.equal(result.scannedPlugins.total, 1)
})

test('the scan stops reporting a plugin once an exact-version exemption covers the host', () => {
  const { home, profile } = exemptFixture()
  try {
    const before = inspectDshHome({ home, profile: 'desktop', runtimeVersion: '0.2.1-rc.4' })
    assert.equal(
      before.findings.some(f => f.id === 'plugin-incompatible'), true,
      'the plugin declares support only for rc.2, so it must be reported first',
    )

    writeFileSync(join(profile, 'compatibility.json'), JSON.stringify({
      'legacy-plugin@1.0.0': ['0.2.1-rc.4'],
    }))
    const after = inspectDshHome({ home, profile: 'desktop', runtimeVersion: '0.2.1-rc.4' })
    assert.equal(
      after.findings.some(f => f.id === 'plugin-incompatible'), false,
      'the host honours this exemption, so the scan must honour it too',
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an exemption for a different runtime version does not silence the finding', () => {
  const { home, profile } = exemptFixture()
  try {
    writeFileSync(join(profile, 'compatibility.json'), JSON.stringify({
      'legacy-plugin@1.0.0': ['0.2.1-rc.2'],
    }))
    const result = inspectDshHome({ home, profile: 'desktop', runtimeVersion: '0.2.1-rc.4' })
    assert.equal(
      result.findings.some(f => f.id === 'plugin-incompatible'), true,
      'exemptions are exact: a different host version must not be covered',
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
