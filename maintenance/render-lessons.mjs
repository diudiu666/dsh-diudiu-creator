#!/usr/bin/env node
// Render the most recent creator-maintenance lessons as a markdown block.
// Used by weekly.ps1 to fill {{LESSONS}} in maintenance-prompt.md.
//
// Usage: node render-lessons.mjs [--limit 3] [--file lessons.json]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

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
const file = path.resolve(args.file || path.join(HERE, 'lessons.json'))
const limit = Math.max(1, Math.min(50, Number(args.limit) || 3))

let data
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
} catch (error) {
  console.log(`（lessons.json 不可读：${error?.message || error}）`)
  process.exit(0)
}

const lessons = Array.isArray(data?.lessons) ? data.lessons.filter((entry) => entry && entry.lesson) : []
lessons.sort((left, right) => String(right.date || '').localeCompare(String(left.date || '')))
const recent = lessons.slice(0, limit)
if (recent.length === 0) {
  console.log('（暂无经验条目）')
  process.exit(0)
}

console.log(recent.map((entry) => [
  `- [${entry.date || '?'}][${entry.confidence || '?'}]${entry.component ? ` (${entry.component})` : ''}`,
  `  cue：${entry.cue || '—'}`,
  `  lesson：${entry.lesson}`,
  `  evidence：${entry.evidence || '—'}`,
].join('\n')).join('\n'))
