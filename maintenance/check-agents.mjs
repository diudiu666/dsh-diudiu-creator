#!/usr/bin/env node
// Budget and reference check for ~/.dsh/AGENTS.md (the always-on rule file).
//
// Borrowed from Harness2's "always-on text is the expensive option" and its
// validation rules: keep a cap on standing text, require named skills to
// exist, and require referenced paths to exist. This is deliberately a
// standalone script (no DSH runtime dependency) so it can run from the weekly
// maintenance flow and from a plain PowerShell session with the bundled Node.
//
// Usage:
//   node check-agents.mjs [--file <path>] [--skills-dir <dir>]
//                         [--max-chars 12000] [--warn-chars 9000]
// Exit codes: 0 clean or warnings only, 1 hard problems, 2 usage/IO error.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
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
const FILE = path.resolve(args.file || path.join(os.homedir(), '.dsh', 'AGENTS.md'))
const SKILLS_DIR = path.resolve(args['skills-dir'] || path.join(os.homedir(), '.dsh', 'skills'))
const MAX_CHARS = Math.max(1, Number(args['max-chars']) || 12000)
const WARN_CHARS = Math.max(1, Number(args['warn-chars']) || 9000)
const LOADER_MAX_BYTES = Math.max(1, Number(args['loader-max-bytes']) || 65536)

const errors = []
const warnings = []

let raw
try {
  raw = fs.readFileSync(FILE, 'utf8')
} catch (error) {
  console.error(`check-agents: cannot read ${FILE}: ${error?.message || error}`)
  process.exit(2)
}
const text = raw.replace(/^\uFEFF/, '')
const chars = text.length
const bytes = Buffer.byteLength(text, 'utf8')
const lineCount = text.split(/\r?\n/).length
const lines = text.split(/\r?\n/)

// ---- budget: chars (Harness2-style standing-text budget) + loader bytes ----
if (bytes > LOADER_MAX_BYTES) {
  errors.push(`字节数 ${bytes} 超过 agent-instructions maxBytes ${LOADER_MAX_BYTES}（当前预设里的加载上限）`)
}
if (chars > MAX_CHARS) {
  errors.push(`常驻字符数 ${chars} 超过预算 ${MAX_CHARS}；先减肥（把细节移进 skill，只在常驻文本留一句触发）再改`)
} else if (chars > WARN_CHARS) {
  warnings.push(`常驻字符数 ${chars} 已超过预警值 ${WARN_CHARS}（预算 ${MAX_CHARS}）：再增长就考虑把可触发的流程移进 skill`)
}

// ---- skills: named triggers and installed skills ----
function readFrontmatter(file) {
  let value
  try {
    value = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return {}
  }
  if (!value.startsWith('---')) return {}
  const end = value.indexOf('\n---', 3)
  if (end < 0) return {}
  const data = {}
  for (const line of value.slice(3, end).split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line.trim())
    if (match) data[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '')
  }
  return data
}

const installed = new Map()
if (fs.existsSync(SKILLS_DIR)) {
  for (const entry of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const skillFile = path.join(SKILLS_DIR, entry.name, 'SKILL.md')
    if (!fs.existsSync(skillFile)) {
      warnings.push(`技能目录 ${entry.name} 下没有 SKILL.md`)
      continue
    }
    const front = readFrontmatter(skillFile)
    if (!front.name) warnings.push(`技能 ${entry.name} 的 SKILL.md 缺少 frontmatter name`)
    else if (front.name !== entry.name) warnings.push(`技能 ${entry.name} 的 frontmatter name=${front.name} 与目录名不一致`)
    if (!front.description) warnings.push(`技能 ${entry.name} 的 SKILL.md 缺少 frontmatter description`)
    installed.set(entry.name, { file: skillFile, description: front.description || '' })
  }
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
function mentions(name) {
  return new RegExp(`(^|[^a-z0-9_-])${escapeRegex(name)}(?=[^a-z0-9_-]|$)`, 'i').test(text)
}
const named = [...installed.keys()].filter((name) => mentions(name))
for (const name of installed.keys()) {
  if (!mentions(name)) {
    warnings.push(`技能 \`${name}\` 已安装但 AGENTS.md 没点名它（DSH 技能目录仍会按 description 展示；要给硬触发就补一句“当…时加载 ${name} 技能”）`)
  }
}

// In lines that read like a skill trigger instruction, backticked kebab-case
// tokens are expected to be installed skill names. Skip known DSH tools.
const TOOL_NAMES = new Set([
  'skill', 'read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'bash', 'ask_user_question',
  'todo_write', 'task', 'subagent', 'subagent_fork', 'workflow', 'present', 'list_agents',
  'send_message', 'wait_agent', 'web_search', 'web_fetch', 'read_image', 'apply_patch',
  'run_code', 'create_goal', 'update_goal', 'get_goal', 'job_list', 'job_output', 'job_kill',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view', 'plugin_manager',
])
const referencedSkillNames = new Set()
const skillLike = /^[a-z0-9][a-z0-9-]*$/
for (let index = 0; index < lines.length; index++) {
  const line = lines[index]
  if (!/skill|技能|加载|load/i.test(line)) continue
  for (const match of line.matchAll(/`([^`]+)`/g)) {
    const token = match[1].trim()
    if (!skillLike.test(token) || !token.includes('-') || TOOL_NAMES.has(token)) continue
    if (installed.has(token)) {
      referencedSkillNames.add(token)
    } else {
      errors.push(`第 ${index + 1} 行技能触发句提到的 \`${token}\` 不是已安装的技能（${SKILLS_DIR} 下没有它）`)
    }
  }
}
for (const name of named) referencedSkillNames.add(name)

// ---- path references ----
const candidates = []
function collectPattern(regex, source) {
  for (const match of text.matchAll(regex)) {
    candidates.push({ token: match[0], source })
  }
}
collectPattern(/[A-Za-z]:[\\/][^\s`"'，。；、）)\]]+/g, 'text')
collectPattern(/[$%]env:USERPROFILE[\\/][^\s`"'，。；、）)\]]*/g, 'text')
collectPattern(/%USERPROFILE%[\\/][^\s`"'，。；、）)\]]*/g, 'text')
collectPattern(/(?:^|[\s`（(])(~[\\/][^\s`"'，。；、）)\]]*)/g, 'text')

function cleanToken(token) {
  let value = token.trim().replace(/^[\s`（(]+/, '')
  value = value.replace(/[.,;:，。；、）)\]]+$/g, '')
  return value
}
function looksLikePlaceholder(value) {
  return /[<>*?{}|]|YYYY|MMDD|\.\.\./.test(value)
}
function resolveToken(token) {
  let value = token
  if (value.startsWith('~')) value = path.join(os.homedir(), value.slice(1))
  value = value.replace(/^\$env:USERPROFILE/i, os.homedir()).replace(/^%USERPROFILE%/i, os.homedir())
  return value
}

const seen = new Set()
const checkedPaths = []
for (const { token: rawToken } of candidates) {
  const token = cleanToken(rawToken)
  if (!token || seen.has(token) || looksLikePlaceholder(token)) continue
  seen.add(token)
  const resolved = resolveToken(token)
  let exists = false
  try {
    exists = fs.existsSync(resolved)
  } catch {}
  checkedPaths.push({ token, resolved, exists })
  if (!exists) errors.push(`AGENTS.md 引用的路径不存在：\`${token}\` → ${resolved}`)
}

// ---- report ----
const pct = Math.round((bytes / LOADER_MAX_BYTES) * 100)
console.log(`file: ${FILE}`)
console.log(`chars: ${chars} (budget ${MAX_CHARS}, warn at ${WARN_CHARS})`)
console.log(`bytes: ${bytes} / ${LOADER_MAX_BYTES} loader maxBytes (${pct}%)`)
console.log(`lines: ${lineCount}`)
console.log(`skills: ${installed.size} installed [${[...installed.keys()].join(', ') || '-'}]; named in AGENTS.md [${named.join(', ') || '-'}]${referencedSkillNames.size ? `; trigger-referenced [${[...referencedSkillNames].join(', ')}]` : ''}`)
const missingPaths = checkedPaths.filter((entry) => !entry.exists)
console.log(`paths: ${checkedPaths.length} referenced, ${missingPaths.length} missing`)
for (const warning of warnings) console.log(`WARN  ${warning}`)
for (const error of errors) console.log(`ERROR ${error}`)
if (errors.length) {
  console.log(`check-agents: FAIL (${errors.length} error(s), ${warnings.length} warning(s))`)
  process.exit(1)
}
console.log(`check-agents: OK (${warnings.length} warning(s))`)
