/**
 * Read-only diagnostics for a local DSH home, focused on the Windows/WSL install-time failures the
 * generic doctor tools do not cover: missing bundles, partial package directories, patch residue,
 * atomic-write lock leftovers, proxy/registry mismatch, and cross-profile drift.
 * @module repair/inspect
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { evaluatePluginCompatibility } from '../compat/evaluate.js'
import { EXEMPTION_FILE, readExemptions } from '../rescue/rescue.js'
import { yamlComplexityProblem } from '../util/yaml-guard.js'
import { isDshWriterLock } from './writer-lock.js'

const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 }

/**
 * Resolve the DSH home directory: explicit option, `DSH_HOME`, then `~/.dsh`.
 * @param {string|undefined} explicit - caller-provided home.
 * @returns {string} absolute-ish home path.
 */
export function resolveDshHome(explicit) {
  return explicit !== undefined && explicit !== '' ? explicit : (process.env.DSH_HOME || join(homedir(), '.dsh'))
}

/**
 * List profile names under a DSH home.
 * @param {string} home - DSH home.
 * @returns {string[]} profile directory names.
 */
export function listProfiles(home) {
  const directory = join(home, 'profiles')
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()
}

function nodeModulesPath(profileDir, name) {
  return join(profileDir, 'node_modules', ...name.split('/'))
}

/**
 * Every path a package.json says its code lives at, as absolute paths.
 *
 * Covers `main`, `module` and every string target inside `exports` (subpath maps included). Conditions are
 * flattened: as long as one listed target exists the package is loadable on some path, and guessing which
 * condition the host will pick is not this tool's job.
 *
 * @param {object} manifest - a parsed package.json.
 * @param {string} directory - the directory holding that manifest.
 * @returns {string[]} absolute paths, de-duplicated, in declaration order.
 */
function declaredEntries(manifest, directory) {
  const targets = []
  for (const field of ['main', 'module']) {
    if (typeof manifest?.[field] === 'string' && manifest[field] !== '') targets.push(manifest[field])
  }
  const flatten = (value) => {
    if (typeof value === 'string') { targets.push(value); return }
    if (Array.isArray(value)) { for (const item of value) flatten(item); return }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) flatten(item)
    }
  }
  flatten(manifest?.exports)
  // Subpath keys such as "./package.json" are metadata, not loadable entries; they still have to exist.
  return [...new Set(targets)]
    .filter((target) => target !== '.' && !target.startsWith('node:') && !target.startsWith('http'))
    .map((target) => join(directory, target))
}

/**
 * Whether a declared entry resolves on disk.
 *
 * A directory target is satisfied by its index file, which is what Node does. A target that does not exist
 * at all is a broken package: the manifest parses, the code it promises does not.
 *
 * @param {string} target - absolute path.
 * @returns {boolean}
 */
function entryReachable(target) {
  if (existsSync(target)) return true
  // Node resolves a directory through package.json "main" or index.*; the directory alone is not enough.
  return ['index.js', 'index.mjs', 'index.cjs'].some((name) => existsSync(join(target, name)))
}

function readJson(filename) {
  return JSON.parse(readFileSync(filename, 'utf8'))
}

function safeReadJson(filename) {
  try {
    return { value: readJson(filename) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

function finding(id, severity, title, detail, extra = {}) {
  return { id, severity, title, detail, ...extra }
}

/**
 * Inspect a DSH home/profile and return structured findings.
 * @param {{home?: string, profile?: string, runtimeVersion?: string}} [options]
 * @returns {{home: string, profiles: string[], profile: string|undefined, profileDir: string|undefined, findings: object[], summary: object}}
 */
export function inspectDshHome({ home, profile, runtimeVersion } = {}) {
  const resolvedHome = resolveDshHome(home)
  const findings = []
  const profiles = listProfiles(resolvedHome)
  const result = { home: resolvedHome, profiles, profile: undefined, profileDir: undefined, findings, summary: {} }

  if (!existsSync(resolvedHome)) {
    findings.push(finding('home-missing', 'error', `DSH home does not exist: ${resolvedHome}`, 'Set --home or DSH_HOME to the directory that contains profiles/.'))
    return withSummary(result)
  }
  if (profiles.length === 0) {
    findings.push(finding('profiles-missing', 'warn', `No profiles under ${join(resolvedHome, 'profiles')}`, 'Start DSH once (dsh web or the desktop app) to create a profile.'))
    return withSummary(result)
  }

  const selected = profile !== undefined && profile !== ''
    ? profile
    : (profiles.includes('desktop') ? 'desktop' : profiles.includes('web') ? 'web' : profiles[0])
  const profileDir = join(resolvedHome, 'profiles', selected)
  result.profile = selected
  result.profileDir = profileDir
  if (!existsSync(profileDir)) {
    findings.push(finding('profile-missing', 'error', `Profile directory does not exist: ${profileDir}`, `Available profiles: ${profiles.join(', ')}`))
    return withSummary(result)
  }

  const manifestPath = join(profileDir, 'package.json')
  let manifest
  if (!existsSync(manifestPath)) {
    findings.push(finding('profile-manifest-missing', 'error', 'Profile package.json is missing', manifestPath))
  } else {
    const read = safeReadJson(manifestPath)
    if (read.error !== undefined) {
      findings.push(finding('profile-manifest-invalid', 'error', 'Profile package.json is not valid JSON', `${manifestPath}: ${read.error}`))
    } else {
      manifest = read.value
    }
  }

  // Bundle, directory and compatibility checks often need the same package.
  // Keep both successful and failed reads local to this inspection.
  const packages = new Map()
  const readPackage = (path) => {
    if (!packages.has(path)) packages.set(path, existsSync(path) ? safeReadJson(path) : { missing: true })
    return packages.get(path)
  }
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  if (manifest !== undefined && bundles.length === 0) {
    findings.push(finding('profile-bundles-empty', 'warn', 'Profile declares no bundles', 'The profile may not boot; check dsh.profile.bundles in package.json.'))
  }
  for (const name of bundles) {
    if (typeof name !== 'string') continue
    // Bundles shipped with the DSH installation are provided by it and are not copied into the profile.
    if (name.startsWith('@deepseek-ai/')) continue
    const directory = nodeModulesPath(profileDir, name)
    const packageJson = join(directory, 'package.json')
    const read = readPackage(packageJson)
    if (read.missing) {
      findings.push(finding('bundle-missing', 'error', `Declared bundle is not installed: ${name}`,
        `Expected ${packageJson}.`, { fix: { kind: 'manual', description: `Install it with: dsh plugin --profile ${selected} add ${name}` } }))
      continue
    }
    if (read.error !== undefined) {
      findings.push(finding('bundle-manifest-invalid', 'error', `Bundle has an unreadable package.json: ${name}`, `${packageJson}: ${read.error}`,
        { fix: { kind: 'quarantine', auto: true, target: directory, description: 'Move the broken bundle directory to quarantine.' } }))
      continue
    }
    // The manifest parsing is not the same question as the code it names being present. A package whose
    // files were not published, or whose build output was cleaned, reads as installed and loads as a shell.
    const entries = declaredEntries(read.value, directory)
    if (entries.length > 0 && !entries.some((entry) => entryReachable(entry))) {
      const shown = entries.slice(0, 3).map((entry) => entry.slice(directory.length + 1).replaceAll('\\', '/'))
      findings.push(finding('bundle-entry-missing', 'error',
        `Bundle is installed but its entry point is missing: ${name}`,
        `package.json declares ${shown.join(', ')}${entries.length > 3 ? ` (+${entries.length - 3} more)` : ''}, and ` +
          `none of them exist under ${directory}. The plugin will load as an empty shell.`,
        { fix: { kind: 'manual', description: `Reinstall it: dsh plugin --profile ${selected} add ${name}` } }))
    }
  }

  if (manifest !== undefined && manifest.dependencies !== null && typeof manifest.dependencies === 'object') {
    for (const [name, spec] of Object.entries(manifest.dependencies)) {
      if (typeof spec !== 'string' || /^(workspace:|file:|link:|git\+|https?:)/.test(spec)) continue
      if (!existsSync(nodeModulesPath(profileDir, name))) {
        findings.push(finding('dependency-missing', 'warn', `Profile dependency is not installed: ${name}`,
          `Declared ${spec} but node_modules/${name} is missing.`, { fix: { kind: 'manual', description: `Run pnpm install in ${profileDir} or reinstall the plugin.` } }))
      }
    }
  }

  const patch = readPatch(profileDir, findings)
  const modulesDir = join(profileDir, 'node_modules')
  const entries = existsSync(modulesDir) ? readdirSync(modulesDir, { withFileTypes: true }) : []
  const candidates = listPackageDirectories(modulesDir, entries)
  inspectNodeModules(candidates, manifest, findings, readPackage)
  inspectResidue(profileDir, entriesIfReadable(profileDir), findings)
  inspectResidue(modulesDir, entries, findings)
  inspectLogs(profileDir, findings)
  inspectEnvironment(resolvedHome, profileDir, findings)
  const installed = manifest === undefined ? [] : collectPlugins(profileDir, manifest, patch, candidates)
  result.incompatiblePlugins = inspectRuntime({ profileDir, installed, runtimeVersion, patch, readPackage }, findings)
  inspectProfileDrift(result, bundles)

  // How many plugins were actually checked, so the UI can say "checked N" instead of implying a
  // sample. Host packages are reported separately because they are the reference, not the subject.
  if (manifest !== undefined) {
    result.scannedPlugins = {
      total: installed.length,
      thirdParty: installed.filter((item) => !item.name.startsWith('@deepseek-ai/')).length,
    }
  }

  return withSummary(result)
}

function readPatch(profileDir, findings) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchPath)) return []
  let parsed
  try {
    const text = readFileSync(patchPath, 'utf8')
    const problem = yamlComplexityProblem(text)
    if (problem !== undefined) throw new Error(problem)
    parsed = parseYaml(text)
  } catch (error) {
    findings?.push(finding('patch-invalid', 'error', 'cordis.patch.yml cannot be parsed', `${patchPath}: ${error instanceof Error ? error.message : String(error)}`,
      { fix: { kind: 'manual', description: 'Fix the YAML or restore the file from a backup before starting DSH.' } }))
    return []
  }
  if (!Array.isArray(parsed)) {
    findings?.push(finding('patch-not-array', 'error', 'cordis.patch.yml must contain a YAML array of patch entries', patchPath,
      { fix: { kind: 'manual', description: 'Restore a known-good patch file; DSH expects a top-level array.' } }))
    return []
  }
  if (!findings) return parsed
  const emptyEntries = parsed.filter((entry) => Array.isArray(entry) && entry.length === 0)
  if (emptyEntries.length > 0) {
    findings.push(finding('patch-empty-entry', 'warn', 'cordis.patch.yml contains empty [] patch entries',
      `${emptyEntries.length} empty array entr${emptyEntries.length === 1 ? 'y' : 'ies'} can make composition fail on some DSH versions.`,
      { fix: { kind: 'rewrite-patch', auto: true, path: patchPath, description: 'Remove top-level empty [] entries and back up the original file.' } }))
  }
  const invalid = parsed.filter((entry) => entry === null || typeof entry !== 'object' || (Array.isArray(entry) && entry.length > 0))
  if (invalid.length > 0) {
    findings.push(finding('patch-invalid-entry', 'warn', 'cordis.patch.yml contains non-object patch entries', `${invalid.length} entries are not objects.`,
      { fix: { kind: 'manual', description: 'Remove the non-object entries by hand.' } }))
  }
  return parsed
}

function inspectNodeModules(candidates, manifest, findings, readPackage) {
  const referenced = new Set([
    ...(Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []),
    ...Object.keys(manifest?.dependencies ?? {}),
  ])
  for (const candidate of candidates) {
    const relevant = referenced.has(candidate.name) || /dsh/i.test(candidate.name)
    if (!relevant) continue
    const packageJson = join(candidate.directory, 'package.json')
    const read = readPackage(packageJson)
    if (read.missing) {
      findings.push(finding('package-dir-broken', 'warn', `Package directory has no package.json: ${candidate.name}`,
        candidate.directory,
        { fix: { kind: 'quarantine', auto: true, target: candidate.directory, description: 'Move the partial directory to quarantine, then reinstall the package.' } }))
      continue
    }
    if (read.error !== undefined) {
      findings.push(finding('package-dir-broken', 'warn', `Package directory has an unreadable package.json: ${candidate.name}`,
        `${packageJson}: ${read.error}`,
        { fix: { kind: 'quarantine', auto: true, target: candidate.directory, description: 'Move the broken directory to quarantine, then reinstall the package.' } }))
    }
  }
}

function inspectResidue(root, entries, findings) {
  const patterns = [/\.bak-/u, /\.lock$/u, /\.lock\.takeover-/u]
  // This tool's own backups look like residue to a pattern that only knows `.bak-`. Flagging the file
  // we just wrote, and offering to quarantine it, would destroy the only copy of what replaced the
  // user's `cordis.patch.yml` — the recovery path for the write that needed the backup.
  const ours = new Set(['cordis.patch.yml.bak-plugin-health', `${EXEMPTION_FILE}.bak-plugin-health`])
  for (const entry of entries) {
    if (ours.has(entry.name) || isDshWriterLock(entry.name)) continue
    if (patterns.some((pattern) => pattern.test(entry.name))) {
      findings.push(finding('residue', 'warn', `Stale residue file: ${entry.name}`, join(root, entry.name),
        { fix: { kind: 'quarantine', auto: true, target: join(root, entry.name), description: 'Move the residue file to quarantine; it can be restored from there.' } }))
    }
  }
}

function inspectLogs(profileDir, findings) {
  const logs = join(profileDir, '.plugin-manager', 'logs')
  if (!existsSync(logs)) return
  let bytes = 0
  try {
    for (const entry of readdirSync(logs, { withFileTypes: true })) {
      if (entry.isFile()) bytes += statSync(join(logs, entry.name)).size
    }
  } catch { return }
  if (bytes > 32 * 1024 * 1024) {
    findings.push(finding('logs-large', 'info', 'Plugin-manager logs are large', `${(bytes / 1024 / 1024).toFixed(1)} MiB under ${logs}.`,
      { fix: { kind: 'manual', description: 'Archive or delete old logs while DSH is stopped.' } }))
  }
}

function inspectEnvironment(home, profileDir, findings) {
  // There was a `proxy-env` warning here, added on the belief that DSH's own requests went through plain
  // global fetch and therefore ignored the proxy unless NODE_USE_ENV_PROXY was set. That was wrong on every
  // host this tool supports, and the advice it gave could stop the desktop app from starting.
  //
  // What actually happens: `installProxyFromEnvironment` runs during profile boot and is reached from
  // @deepseek-ai/dsh 0.1.7-rc.2, 0.2.0-rc.2, 0.2.1-rc.5, 0.2.2-alpha.3 and 0.2.2-rc.1 alike — checked by
  // installing each and grepping. It resolves the policy, writes it into its own environment, and installs an
  // undici global dispatcher, so the host's requests are proxied. It deliberately does not set
  // NODE_USE_ENV_PROXY on itself: that name appears only in `proxyEnvironmentForChild`, the overlay built for
  // spawned processes. So "proxy configured, flag absent" is the normal healthy state, not a fault.
  //
  // The remedy was the dangerous part. Node reads NODE_USE_ENV_PROXY in its prelude, before any JavaScript
  // runs, so a scheme-less value such as `127.0.0.1:6074` — which the Windows proxy dialog and
  // `npm config set proxy` both produce, and which dsh-http-proxy tolerates — makes the process exit with
  // ERR_INVALID_URL before the window exists. Reproduced on Node 24.19.0: with the flag the child exits 1
  // printing nothing, without it the same value starts normally.
  //
  // Do not re-add a version-gated variant. There is no supported host in which the dispatcher is missing.
  if (platform() === 'linux') {
    try {
      const version = readFileSync('/proc/version', 'utf8')
      if (/microsoft/i.test(version)) {
        findings.push(finding('wsl-detected', 'info', 'WSL environment detected', 'Windows paths and native binaries behave differently from native Linux; check /mnt mount performance and CRLF handling.'))
      }
    } catch { /* not Linux or unreadable */ }
  }
  if (platform() === 'win32' && profileDir.length > 240) {
    findings.push(finding('long-path', 'warn', 'Profile path is long for Windows', `${profileDir.length} characters; enable long-path support and prefer a short DSH_HOME.`))
  }
  const npmrc = join(home, '.npmrc')
  if (existsSync(npmrc)) {
    try {
      const registry = readFileSync(npmrc, 'utf8').match(/^registry\s*=\s*(.+)$/mu)?.[1]?.trim()
      if (registry !== undefined && !/^https:\/\/registry\.npmjs\.org\/?$/u.test(registry)) {
        findings.push(finding('registry-mirror', 'info', `Custom npm registry: ${registry}`, 'Plugin installs use this registry; confirm it serves the versions the market lists.'))
      }
    } catch { /* unreadable */ }
  }
}

/**
 * Every plugin package actually installed in a profile, not just the ones listed in
 * `dsh.profile.bundles`.
 *
 * A profile can also pull plugins in through `cordis.patch.yml` insert entries, and pnpm keeps
 * packages in `node_modules` that the bundle list does not mention. Checking only `bundles` reports
 * a clean profile while a broken plugin sits right next to it.
 * @param {string} profileDir - profile directory.
 * @param {object} manifest - the profile package.json.
 * @returns {{name: string, directory: string, source: string}[]} installed plugins, de-duplicated.
 */
export function listInstalledPlugins(profileDir, manifest) {
  const directory = join(profileDir, 'node_modules')
  const candidates = listPackageDirectories(directory, entriesIfReadable(directory))
  return collectPlugins(profileDir, manifest, readPatch(profileDir), candidates)
}

function collectPlugins(profileDir, manifest, patch, candidates) {
  const found = new Map()
  const add = (name, source, directory) => {
    if (typeof name !== 'string' || name === '' || found.has(name)) return
    found.set(name, { name, directory: directory ?? nodeModulesPath(profileDir, name), source })
  }

  // Preserve the most specific source when a package is mentioned more than once.
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  for (const name of bundles) add(name, 'bundle')
  for (const name of Object.keys(manifest?.dependencies ?? {})) add(name, 'dependency')
  // Discovery accepts a name even inside a malformed insert. YAML aliases
  // can refer back to a previous node, so visit each object at most once.
  const seen = new WeakSet()
  const visit = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
    } else {
      add(node.name, 'patch')
      visit(node.insert)
    }
  }
  visit(patch)

  for (const candidate of candidates) {
    if (/dsh/i.test(candidate.name)) add(candidate.name, 'node_modules', candidate.directory)
  }
  return [...found.values()]
}

// Only rows in actual patch lists can disable a plugin or identify it for rescue.
function patchOverrides(entries) {
  const idByName = new Map()
  const disabled = new Set()
  const seen = new WeakSet()
  const visit = (list) => {
    if (!Array.isArray(list) || seen.has(list)) return
    seen.add(list)
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const { name, id } = entry
      if (typeof name === 'string' && name !== '') {
        if (typeof id === 'string' && !idByName.has(name)) idByName.set(name, id)
        if (entry.disabled === true) disabled.add(name)
      }
      visit(entry.insert)
    }
  }
  visit(entries)
  return { idByName, disabled }
}

function entriesIfReadable(directory) {
  try { return readdirSync(directory, { withFileTypes: true }) } catch { return [] }
}

// Expand one level for scoped packages, retaining pnpm's symlinked entries.
function listPackageDirectories(directory, entries) {
  const out = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    if (entry.name.startsWith('@')) {
      const scopeDir = join(directory, entry.name)
      for (const child of entriesIfReadable(scopeDir)) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue
        out.push({ name: `${entry.name}/${child.name}`, directory: join(scopeDir, child.name) })
      }
      continue
    }
    out.push({ name: entry.name, directory: join(directory, entry.name) })
  }
  return out
}

function inspectRuntime({ profileDir, installed, runtimeVersion, patch, readPackage }, findings) {
  if (runtimeVersion === undefined || runtimeVersion === '') return []
  const incompatible = []
  const exemptions = readExemptions(profileDir)
  const { disabled, idByName } = patchOverrides(patch)
  for (const { name, directory } of installed) {
    if (name.startsWith('@deepseek-ai/') || disabled.has(name)) continue
    const manifestPath = join(directory, 'package.json')
    const read = readPackage(manifestPath)
    if (read.missing || read.error !== undefined) continue
    try {
      const issue = evaluatePluginCompatibility(read.value, { runtimeVersion, exemptions })
      if (issue !== undefined && !issue.exempted) {
        findings.push(finding('plugin-incompatible', 'warn', `Installed plugin is incompatible with dsh ${runtimeVersion}: ${issue.name}@${issue.version}`,
          `Unmet requirements: ${Object.entries(issue.requirements).map(([key, range]) => `${key} ${range}`).join(', ')}.`,
          { fix: { kind: 'manual', description: 'Update the plugin, install a compatible version, or grant an exact-version exemption.' } }))
        // Carry the identity forward so the rescue flow can rehearse this exact version
        // without re-parsing the finding title.
        incompatible.push({ name: issue.name, version: issue.version, requirements: issue.requirements, id: idByName.get(issue.name) ?? null })
      }
    } catch {
      findings.push(finding('plugin-manifest-invalid', 'warn', `Cannot evaluate requirements for ${name}`, manifestPath))
    }
  }
  return incompatible
}

function inspectProfileDrift({ home, profile: selected, profiles, findings }, bundles) {
  if (profiles.length < 2) return
  const readBundles = (name) => {
    try {
      const value = readJson(join(home, 'profiles', name, 'package.json'))
      return Array.isArray(value?.dsh?.profile?.bundles) ? value.dsh.profile.bundles : []
    } catch {
      return []
    }
  }
  const selectedBundles = new Set(bundles)
  const others = profiles.filter((name) => name !== selected)
  for (const other of others) {
    const otherBundles = new Set(readBundles(other))
    const missing = [...otherBundles].filter((name) => !selectedBundles.has(name))
    const extra = [...selectedBundles].filter((name) => !otherBundles.has(name))
    if (missing.length > 0 || extra.length > 0) {
      findings.push(finding('profile-drift', 'info', `Profile "${selected}" and "${other}" have different plugin sets`,
        [`only in ${other}: ${missing.join(', ') || '(none)'}`, `only in ${selected}: ${extra.join(', ') || '(none)'}`].join('; '),
        { fix: { kind: 'manual', description: 'Install the missing bundles in the other profile deliberately; profiles are isolated by design.' } }))
    }
  }
}

function withSummary(result) {
  const summary = { error: 0, warn: 0, info: 0, autoFixable: 0 }
  result.findings.sort((left, right) => SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity])
  for (const item of result.findings) {
    summary[item.severity] += 1
    if (item.fix?.auto === true) summary.autoFixable += 1
  }
  result.summary = summary
  return result
}

export { SEVERITY_ORDER }
