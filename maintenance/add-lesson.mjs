#!/usr/bin/env node
// Append at most one transferable lesson to lessons.json (Harness2-style
// cue / lesson / evidence / confidence), with dedupe and validation.
//
// Usage:
//   node add-lesson.mjs --cue "<situation shape>" --lesson "<component: operation>"
//                       --evidence "<why we believe it>" [--confidence low|medium|high]
//                       [--component <component>] [--date yyyy-mm-dd] [--file lessons.json]
//
// The maintenance prompt asks the weekly agent to call this only after a real
// adopted change. Exit codes: 0 added/already present, 1 invalid args, 2 IO error.

import crypto from 'node:crypto'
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
const cue = String(args.cue || '').trim()
const lesson = String(args.lesson || '').trim()
const evidence = String(args.evidence || '').trim()
const confidence = String(args.confidence || 'medium').trim().toLowerCase()
const component = String(args.component || '').trim()
const date = String(args.date || new Date().toISOString().slice(0, 10)).trim()
const file = path.resolve(args.file || path.join(HERE, 'lessons.json'))

if (!cue || !lesson || !evidence) {
  console.error('add-lesson: --cue, --lesson and --evidence are required')
  process.exit(1)
}
if (!['low', 'medium', 'high'].includes(confidence)) {
  console.error('add-lesson: --confidence must be low, medium or high')
  process.exit(1)
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error('add-lesson: --date must be yyyy-mm-dd')
  process.exit(1)
}
if ([cue, lesson, evidence].some((value) => value.length > 600)) {
  console.error('add-lesson: cue/lesson/evidence must each be <= 600 characters')
  process.exit(1)
}

let data = { version: 1, lessons: [] }
if (fs.existsSync(file)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    if (parsed && Array.isArray(parsed.lessons)) data = parsed
    else data = { version: 1, lessons: [] }
  } catch (error) {
    console.error(`add-lesson: cannot parse ${file}: ${error?.message || error}`)
    process.exit(2)
  }
}

const duplicate = data.lessons.find((entry) => entry && entry.cue === cue && entry.lesson === lesson)
if (duplicate) {
  console.log(`add-lesson: already present (${duplicate.id || 'no id'}); nothing added`)
  process.exit(0)
}

const id = `${date}-${crypto.createHash('sha1').update(`${cue}\n${lesson}`).digest('hex').slice(0, 8)}`
data.lessons.push({
  id,
  date,
  ...(component ? { component } : {}),
  cue,
  lesson,
  evidence,
  confidence,
})
data.version = data.version || 1

try {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
} catch (error) {
  console.error(`add-lesson: cannot write ${file}: ${error?.message || error}`)
  process.exit(2)
}
console.log(`add-lesson: added ${id} (${confidence}); total ${data.lessons.length}`)
