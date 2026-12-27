#!/usr/bin/env node
// Private maintenance smoke for dsh-diudiu-creator.
//
// It runs the candidate repository in a fresh, disposable DSH_HOME and checks
// the creator preset without sending a model request:
//
//   stage A  compose a disposable web profile + the candidate creator bundle
//            and assert the composed `preset-cordis` row (patched identity,
//            skill-filesystem without customSkillDirs, pruner thresholds, and
//            every candidate row id present).
//   stage B  boot that profile once. The smoke-probe plugin reports the real
//            composition: the preset is registered (all rows imported and
//            activated), it is the default and composed onto an agent, key
//            tools incl. the subagent tools are visible, and the user skills
//            from the disposable DSH_HOME are discovered and loadable.
//
// Nothing touches the live profile: DSH_HOME points at a temp directory and
// user skills are only read through a junction. The temp directory is removed
// on success and kept on failure for inspection.
//
// Usage (Node >= 20 not required by the script itself, but the real tests use
// the bundled DSH Node):
//   node smoke.mjs [--repo <creator repo>] [--expect-skills oil-ui,project-shared-memory]
//                  [--timeout-ms 180000] [--keep]
//
// Exit codes: 0 pass, 2 checks failed, 1 internal error.

import { spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    if (key === 'keep' || key === 'help') {
      out[key] = true
      continue
    }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next
      i += 1
    } else {
      out[key] = true
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log('usage: node smoke.mjs [--repo <dir>] [--expect-skills a,b] [--timeout-ms 180000] [--keep]')
  process.exit(0)
}

// Candidate repo resolution: --repo / CREATOR_REPO → repo.txt beside the script
// (written at install time) → the parent directory when this file runs from
// <repo>/maintenance. No machine-specific path is baked into the template.
function resolveRepo() {
  const explicit = args.repo || process.env.CREATOR_REPO
  if (explicit) return resolve(explicit)
  const repoFile = join(HERE, 'repo.txt')
  if (existsSync(repoFile)) {
    const first = readFileSync(repoFile, 'utf8')
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)[0]
      .trim()
    if (first) return resolve(first)
  }
  const parent = dirname(HERE)
  if (existsSync(join(parent, 'package.json')) && existsSync(join(parent, 'cordis.patch.yml'))) return parent
  return ''
}
const REPO = resolveRepo()
if (!REPO) {
  console.log('smoke: cannot locate the candidate repo; pass --repo, set CREATOR_REPO, put repo.txt beside the script, or run from <repo>/maintenance')
  process.exit(1)
}
const EXPECT_SKILLS = String(
  args['expect-skills'] || process.env.CREATOR_SMOKE_EXPECT_SKILLS || 'oil-ui,project-shared-memory',
)
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean)
const TIMEOUT_MS = Math.max(30000, Number(args['timeout-ms']) || 180000)
const KEEP = args.keep === true

// NOTE: DSH_INSTALL_DIR is already used by DSH itself (it points at the dsh
// package inside app.asar), so the desktop-install override needs its own name.
const INSTALL_DIR =
  process.env.CREATOR_DSH_DESKTOP_DIR || join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness')
const DSH_EXE = process.env.CREATOR_DSH_EXE || join(INSTALL_DIR, 'DeepSeek Harness.exe')
const DSH_CLI = join(
  INSTALL_DIR,
  'resources',
  'app.asar',
  'dsh',
  'node_modules',
  '@deepseek-ai',
  'dsh-desktop-host',
  'lib',
  'cli.js',
)

function tail(text, max = 2500) {
  const value = String(text ?? '')
  return value.length <= max ? value : value.slice(value.length - max)
}

// Spawn the desktop runtime as Node directly (same as dsh.cmd) so no cmd.exe
// quoting is involved and the timeout can terminate the process itself.
function runDsh(cliArgs, { env = {}, timeoutMs = 120000 } = {}) {
  return new Promise((resolvePromise) => {
    if (process.platform !== 'win32' || !existsSync(DSH_EXE)) {
      resolvePromise({
        code: null,
        signal: '',
        timedOut: false,
        stdout: '',
        stderr: '',
        error: new Error(`DSH desktop executable not found: ${DSH_EXE} (set CREATOR_DSH_DESKTOP_DIR if it lives elsewhere)`),
      })
      return
    }
    const childEnv = { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' }
    delete childEnv.DEEPSEEK_API_KEY
    delete childEnv.DSH_PERMISSION_MODE
    let child
    try {
      child = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, ...cliArgs], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      resolvePromise({ code: null, signal: '', timedOut: false, stdout: '', stderr: '', error })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {}
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ code: null, signal: '', timedOut, stdout, stderr, error })
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ code, signal: signal || '', timedOut, stdout, stderr, error: null })
    })
  })
}

function loadYaml() {
  const requireFromRepo = createRequire(join(REPO, 'package.json'))
  const yaml = requireFromRepo('js-yaml')
  const JsType = new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct: (value) => ({ $js: value }),
  })
  return { yaml, schema: yaml.DEFAULT_SCHEMA.extend([JsType]) }
}

function findPresetEntry(entries) {
  return (Array.isArray(entries) ? entries : []).find((entry) => entry && entry.id === 'preset-cordis')
}

// Group rows keep their children in `config` (an array) or `plugins`.
function flattenRows(rows, out = []) {
  if (!Array.isArray(rows)) return out
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    out.push(row)
    if (Array.isArray(row.config)) flattenRows(row.config, out)
    if (Array.isArray(row.plugins)) flattenRows(row.plugins, out)
  }
  return out
}

function owns(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key)
}

function checkComposedPreset(dumpText, candidatePatchText) {
  const checks = []
  const add = (id, ok, detail = '') => checks.push({ id, ok: Boolean(ok), detail: String(detail ?? '') })
  const { yaml, schema } = loadYaml()
  const composedEntries = yaml.load(dumpText, { schema })
  const candidateEntries = yaml.load(candidatePatchText, { schema })
  const composed = findPresetEntry(composedEntries)
  const candidate = findPresetEntry(candidateEntries)
  add('preset-cordis.exists', Boolean(composed), composed ? '' : 'id-targeted patch did not produce the row')
  add('preset-cordis.upstream-target-included', Boolean(candidate), candidate ? '' : 'candidate patch has no preset-cordis row')
  if (!composed || !candidate) return { ok: false, checks }

  add('preset.id', composed.config?.id === 'cordis', `id=${composed.config?.id}`)
  add('preset.displayName', composed.config?.name === '创造模式', `name=${composed.config?.name}`)

  const composedRows = flattenRows(composed.config?.plugins || [])
  const candidateRows = flattenRows(candidate.config?.plugins || [])
  const composedIds = new Set(composedRows.map((row) => row.id).filter(Boolean))
  const candidateIds = new Set(candidateRows.map((row) => row.id).filter(Boolean))
  const missing = [...candidateIds].filter((id) => !composedIds.has(id))
  const extra = [...composedIds].filter((id) => !candidateIds.has(id))
  add(
    'preset.rows.matchCandidate',
    missing.length === 0 && extra.length === 0,
    missing.length || extra.length
      ? `missing: ${missing.join(', ') || '-'}; extra: ${extra.join(', ') || '-'}`
      : `${composedRows.length} rows incl. groups`,
  )

  const skillRow = composedRows.find((row) => row.id === 'skill-filesystem')
  add(
    'skill-filesystem.defaultRoots',
    Boolean(skillRow) && !owns(skillRow?.config, 'customSkillDirs'),
    !skillRow ? 'row missing' : owns(skillRow.config, 'customSkillDirs') ? 'customSkillDirs is still set' : 'no customSkillDirs',
  )

  const pruner = composedRows.find((row) => row.id === 'tool-result-pruner')
  const prunerConfig = pruner?.config || {}
  add(
    'tool-result-pruner.thresholds',
    prunerConfig.thresholdChars === 4096 && prunerConfig.headChars === 2048 && prunerConfig.tailChars === 1024,
    pruner
      ? `threshold=${prunerConfig.thresholdChars} head=${prunerConfig.headChars} tail=${prunerConfig.tailChars}`
      : 'row missing',
  )

  return { ok: checks.every((check) => check.ok), checks }
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function printResult(title, checks) {
  for (const check of checks) {
    console.log(`${check.ok ? 'ok  ' : 'FAIL'} ${title}:${check.id}${check.detail ? ` — ${check.detail}` : ''}`)
  }
}

const startedAt = new Date().toISOString()
const home = mkdtempSync(join(tmpdir(), 'dsh-creator-smoke-'))
const env = { DSH_HOME: home }
const logDir = join(HERE, 'log')
mkdirSync(logDir, { recursive: true })
const stampText = stamp()

let structural = { ok: false, checks: [] }
let probeReport = null
let probeRun = null
let internalError = null
let probeError = null
const logSteps = []

try {
  if (process.platform !== 'win32' || !existsSync(DSH_EXE)) {
    throw new Error(`DSH desktop executable not found: ${DSH_EXE} (set CREATOR_DSH_DESKTOP_DIR if it lives elsewhere)`)
  }
  if (!existsSync(join(REPO, 'package.json'))) {
    throw new Error(`candidate repository not found: ${REPO}`)
  }

  // 0. Fresh disposable profile from the shipped web template. The web
  //    template is the one that carries the upstream `preset-cordis` row
  //    which the creator bundle patches (the web server is only started in
  //    the probe step and binds an ephemeral port).
  const init = await runDsh(['--profile', 'smoke', '--from-default-profile', 'web', '--dump-config'], {
    env,
    timeoutMs: 120000,
  })
  logSteps.push({ step: 'init-profile', code: init.code, timedOut: init.timedOut, stderrTail: tail(init.stderr) })
  if (init.timedOut) throw new Error(`timed out creating the disposable profile\n${tail(init.stderr)}`)
  if (init.code !== 0) throw new Error(`could not create the disposable profile (exit ${init.code})\n${tail(init.stderr)}`)

  // 1. Link the candidate repository as the creator bundle. The DSH plugin
  //    manager runs pnpm for us and appends the bundle to the profile layer.
  const addCandidate = await runDsh(['plugin', '--profile', 'smoke', 'add', REPO], {
    env,
    timeoutMs: 300000,
  })
  logSteps.push({ step: 'add-candidate', code: addCandidate.code, timedOut: addCandidate.timedOut, stderrTail: tail(addCandidate.stderr), stdoutTail: tail(addCandidate.stdout) })
  if (addCandidate.timedOut) throw new Error(`timed out installing the candidate bundle\n${tail(addCandidate.stderr)}`)
  if (addCandidate.code !== 0) {
    throw new Error(`could not install the candidate bundle (exit ${addCandidate.code})\n${tail(addCandidate.stderr)}${tail(addCandidate.stdout)}`)
  }

  // 2. Put the probe plugin into the profile's node_modules. It has no
  //    dependencies and is only referenced by the profile patch below.
  const profileDir = join(home, 'profiles', 'smoke')
  const nodeModules = join(profileDir, 'node_modules')
  const probeSrc = join(HERE, 'smoke-probe')
  const probeDst = join(nodeModules, 'dsh-creator-smoke-probe')
  rmSync(probeDst, { recursive: true, force: true })
  cpSync(probeSrc, probeDst, { recursive: true })

  // 3. Profile overlay: make `cordis` the default preset and load the probe.
  const patchText = [
    '# Generated by creator-maintenance/smoke.mjs — disposable probe profile.',
    '- id: agent-preset-registry',
    '  config:',
    '    default: cordis',
    '    selectedDefault: cordis',
    '- insert:',
    '    - id: creator-smoke-probe',
    '      name: dsh-creator-smoke-probe',
    '',
  ].join('\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), patchText, 'utf8')

  // 4. User skills: point the disposable DSH_HOME's user skill root at the
  //    real read-only skills directory. Nothing is copied or written there.
  const userSkills = join(homedir(), '.dsh', 'skills')
  if (existsSync(userSkills)) {
    try {
      symlinkSync(userSkills, join(home, 'skills'), 'junction')
    } catch (error) {
      logSteps.push({ step: 'skills-junction', error: String(error?.message || error) })
    }
  } else {
    logSteps.push({ step: 'skills-junction', skipped: `no skills directory at ${userSkills}` })
  }
  const workspace = join(home, 'probe-workspace')
  mkdirSync(workspace, { recursive: true })

  // 5. Stage A: compose the real config and check the patched preset row.
  const dump = await runDsh(['--profile', 'smoke', '--dump-config'], { env, timeoutMs: 120000 })
  logSteps.push({ step: 'dump-config', code: dump.code, timedOut: dump.timedOut, stderrTail: tail(dump.stderr) })
  if (dump.timedOut) throw new Error(`timed out dumping the composed config\n${tail(dump.stderr)}`)
  if (dump.code !== 0) throw new Error(`could not compose the probe profile (exit ${dump.code})\n${tail(dump.stderr)}`)
  let candidatePatchText
  try {
    candidatePatchText = readFileSync(join(REPO, 'cordis.patch.yml'), 'utf8')
  } catch (error) {
    throw new Error(`could not read the candidate cordis.patch.yml: ${error?.message || error}`)
  }
  try {
    structural = checkComposedPreset(dump.stdout, candidatePatchText)
  } catch (error) {
    // js-yaml missing, or the dump is not the expected shape: surface the
    // actual parser error instead of pretending the structural stage passed.
    internalError = new Error(`stage A could not parse the composed config: ${error?.message || error}`)
  }

  // 6. Stage B: boot the disposable web profile once. The probe writes its
  //    report and asks the launcher to exit before the web server matters.
  const reportPath = join(home, 'smoke-report.json')
  probeRun = await runDsh(['--profile', 'smoke', '--port', '0', '--no-open'], {
    env: {
      ...env,
      CREATOR_SMOKE_CWD: workspace,
      CREATOR_SMOKE_OUT: reportPath,
      CREATOR_SMOKE_EXPECT_SKILLS: EXPECT_SKILLS.join(','),
    },
    timeoutMs: TIMEOUT_MS,
  })
  logSteps.push({ step: 'probe-boot', code: probeRun.code, timedOut: probeRun.timedOut, stderrTail: tail(probeRun.stderr, 4000), stdoutTail: tail(probeRun.stdout, 1000) })
  if (probeRun.timedOut) {
    probeError = `probe boot timed out after ${TIMEOUT_MS}ms (no appExit from the agent/probe)`
  } else if (existsSync(reportPath)) {
    try {
      probeReport = JSON.parse(readFileSync(reportPath, 'utf8'))
    } catch (error) {
      probeError = `probe report is not valid JSON: ${error?.message || error}`
    }
  } else {
    probeError = `probe report missing (exit ${probeRun.code}${probeRun.signal ? `, signal ${probeRun.signal}` : ''})`
  }
} catch (error) {
  if (!internalError) internalError = error instanceof Error ? error : new Error(String(error))
}

const structuralOk = Boolean(structural.ok) && !internalError
const bootOk = Boolean(probeReport?.ok) && !probeError && !(probeRun?.timedOut)
const ok = structuralOk && bootOk && !internalError

const summary = {
  kind: 'creator-smoke',
  startedAt,
  finishedAt: new Date().toISOString(),
  repo: REPO,
  node: process.version,
  platform: process.platform,
  expectedSkills: EXPECT_SKILLS,
  ok,
  structural: { ok: structuralOk, checks: structural.checks },
  boot: {
    ok: bootOk,
    error: probeError || (probeReport?.ok === false ? 'probe checks failed' : ''),
    report: probeReport,
    exit: probeRun ? { code: probeRun.code, signal: probeRun.signal, timedOut: probeRun.timedOut } : null,
  },
  internalError: internalError ? String(internalError.message || internalError) : '',
  tempHome: home,
  kept: false,
  steps: logSteps,
}

// Success cleans up; failure keeps the disposable home for inspection.
if (ok && !KEEP) {
  try {
    rmSync(home, { recursive: true, force: true })
    summary.kept = false
  } catch (error) {
    summary.cleanupError = String(error?.message || error)
    summary.kept = true
  }
} else {
  summary.kept = true
}

try {
  writeFileSync(join(logDir, `smoke-${stampText}.json`), JSON.stringify(summary, null, 2), 'utf8')
  writeFileSync(join(logDir, 'smoke-latest.json'), JSON.stringify(summary, null, 2), 'utf8')
} catch (error) {
  console.log(`[smoke] could not write log: ${error?.message || error}`)
}

console.log(`creator smoke: ${ok ? 'PASS' : 'FAIL'} (repo: ${REPO})`)
if (internalError) console.log(`  internal: ${internalError.message || internalError}`)
if (structural.checks.length) printResult('stageA', structural.checks)
if (probeReport?.results?.length) printResult('stageB', probeReport.results)
if (probeError) console.log(`  boot: ${probeError}`)
if (!ok) {
  console.log(`  kept temp home: ${home}`)
  const stderrTail = probeRun?.stderr ? tail(probeRun.stderr, 1500) : ''
  if (stderrTail) console.log(`  probe stderr tail:\n${stderrTail}`)
  console.log(`  report: ${join(logDir, 'smoke-latest.json')}`)
} else {
  console.log(`  report: ${join(logDir, 'smoke-latest.json')}`)
}

process.exit(ok ? 0 : internalError ? 1 : 2)
