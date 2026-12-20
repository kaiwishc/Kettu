// Factory Droid local session usage reader:
// Scans `<home>/.factory/sessions/*/*.settings.json` (plus any user-configured extra paths),
// skipping non-session files such as `auth*`. Reads only the first 16 KiB line of the sibling
// `.jsonl` file for `session_start.cwd`. Writes idempotent per-session, per-model snapshot rows
// relying on `UsageDb`'s `keepsNewer` merge rule so repeated scans never double-count.

import type { BigIntStats } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { unchanged } from '../lines'
import { normalizeModel, type LogReader, type ScanContext, type UsageRow } from '../model'

const AGENT_ID = 'droid'
const SETTINGS_SUFFIX = '.settings.json'
const JSONL_HEAD_BYTES = 16 * 1024

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function cursorIdOf(agentId: AgentId, file: string): string {
  return agentId === AGENT_ID ? file : `${agentId}:${file}`
}

function isTargetSettingsFile(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower.startsWith('.') || lower.startsWith('auth')) return false
  return lower.endsWith(SETTINGS_SUFFIX) && name.length > SETTINGS_SUFFIX.length
}

function sessionRoots(home: string, platform: Platform, extraPaths?: readonly string[]): string[] {
  const p = pathModule(platform)
  const list = [p.join(home, '.factory', 'sessions')]
  for (const extra of extraPaths ?? []) {
    const trimmed = extra.trim()
    if (trimmed) list.push(p.resolve(home, trimmed))
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of list) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    out.push(dir)
  }
  return out
}

async function statFile(file: string): Promise<BigIntStats | null> {
  try {
    const st = await stat(file, { bigint: true })
    return st.isFile() ? st : null
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

async function listSettingsFiles(
  root: string,
): Promise<{ file: string; st: BigIntStats }[] | null> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
  const out: { file: string; st: BigIntStats }[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = path.join(root, entry.name)
    if (entry.isFile() && isTargetSettingsFile(entry.name)) {
      const st = await statFile(full)
      if (st) out.push({ file: full, st })
      continue
    }
    if (!entry.isDirectory()) continue
    const children = await readdir(full, { withFileTypes: true }).catch(() => [])
    for (const child of children) {
      if (!child.isFile() || !isTargetSettingsFile(child.name)) continue
      const childFile = path.join(full, child.name)
      const st = await statFile(childFile)
      if (st) out.push({ file: childFile, st })
    }
  }
  return out
}

/** Reads only the first 16 KiB line of the sibling `.jsonl` to extract `session_start.cwd`. */
async function readSessionCwd(settingsFile: string): Promise<string | null> {
  const jsonlFile = `${settingsFile.slice(0, -SETTINGS_SUFFIX.length)}.jsonl`
  let handle
  try {
    handle = await open(jsonlFile, 'r')
    if (!(await handle.stat()).isFile()) return null
    const buf = Buffer.alloc(JSONL_HEAD_BYTES)
    const { bytesRead } = await handle.read(buf, 0, JSONL_HEAD_BYTES, 0)
    if (bytesRead <= 0) return null
    const chunk = buf.subarray(0, bytesRead).toString('utf8')
    const newline = chunk.indexOf('\n')
    const firstLine = (newline >= 0 ? chunk.slice(0, newline) : chunk).trim()
    if (!firstLine) return null
    const parsed: unknown = JSON.parse(firstLine)
    if (!isRecord(parsed)) return null
    if (parsed.type !== undefined && parsed.type !== 'session_start') return null
    return typeof parsed.cwd === 'string' && parsed.cwd.trim() ? parsed.cwd.trim() : null
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

interface AggregatedBucket {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function addBucket(
  target: Map<string, AggregatedBucket>,
  model: string,
  raw: Record<string, unknown>,
): void {
  const input = count(raw.inputTokens)
  const output = count(raw.outputTokens)
  const cacheRead = count(raw.cacheReadTokens)
  const cacheWrite = count(raw.cacheCreationTokens)
  if (input + output + cacheRead + cacheWrite === 0) return
  const existing = target.get(model)
  if (existing) {
    existing.input += input
    existing.output += output
    existing.cacheRead += cacheRead
    existing.cacheWrite += cacheWrite
  } else {
    target.set(model, { input, output, cacheRead, cacheWrite })
  }
}

function parseSettingsRows(
  text: string,
  agentId: AgentId,
  sessionId: string,
  project: string | null,
  at: number,
): UsageRow[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!isRecord(parsed)) return []
  const tokenUsage = isRecord(parsed.tokenUsage) ? parsed.tokenUsage : null
  if (!tokenUsage) return []

  const buckets = new Map<string, AggregatedBucket>()
  const byModel = isRecord(tokenUsage.byModel) ? tokenUsage.byModel : null
  if (byModel && Object.keys(byModel).length > 0) {
    for (const [rawModel, value] of Object.entries(byModel)) {
      if (!isRecord(value)) continue
      addBucket(buckets, normalizeModel(rawModel), value)
    }
  } else {
    const fallbackModel = typeof parsed.model === 'string' ? normalizeModel(parsed.model) : ''
    addBucket(buckets, fallbackModel, tokenUsage)
  }

  const rows: UsageRow[] = []
  let first = true
  for (const [model, totals] of buckets) {
    const modelKey = model || 'unknown'
    rows.push({
      key: `${agentId}:${sessionId}:${modelKey}`,
      source: 'log',
      agentId,
      sessionId,
      project,
      model,
      at,
      input: totals.input,
      // `thinkingTokens` is already included in Droid's `outputTokens`, so `reasoning` stays null
      // to avoid double-counting in `rowTotal`.
      output: totals.output,
      reasoning: null,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      cacheWrite1h: 0,
      turn: first ? 1 : 0,
      // `factoryCredits` is not USD; leave null so the price list estimates cost.
      cost: null,
    })
    first = false
  }
  return rows
}

export function createDroidReader(agentId: AgentId = AGENT_ID): LogReader {
  return {
    agentId,

    locations(_env, home, platform = process.platform, extraPaths) {
      return sessionRoots(home, platform, extraPaths)
    },

    forAgent: (id) => createDroidReader(id),

    async scan(context: ScanContext) {
      const roots = sessionRoots(context.home, context.platform, context.extraPaths)
      let foundAny = false
      const pending: { file: string; st: BigIntStats; cursorId: string }[] = []

      for (const root of roots) {
        const files = await listSettingsFiles(root)
        if (!files) continue
        foundAny = true
        for (const { file, st } of files) {
          const cursorId = cursorIdOf(agentId, file)
          const rawCursor = context.cursor(cursorId)
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          if (unchanged(cursor, Number(st.size), st.mtimeNs)) continue
          pending.push({ file, st, cursorId })
        }
      }

      if (!foundAny) return false
      if (pending.length === 0) return true

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + Number(item.st.size), 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        const size = Number(item.st.size)
        try {
          const sessionId = path.basename(item.file).slice(0, -SETTINGS_SUFFIX.length)
          const [text, project] = await Promise.all([
            readFile(item.file, 'utf8'),
            readSessionCwd(item.file),
          ])
          const at = Number(item.st.mtimeNs / 1_000_000n)
          const rows = parseSettingsRows(text, agentId, sessionId, project, at)
          context.commit(rows, {
            id: item.cursorId,
            agentId,
            size,
            mtimeNs: item.st.mtimeNs,
            offset: 0,
            tail: null,
            state: null,
          })
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT' || code === 'ENOTDIR') continue
          context.log(
            'warn',
            `Could not read Droid session usage ${item.file}: ${(error as Error).message}`,
          )
        } finally {
          context.done(size)
        }
      }
      return true
    },
  }
}

export const droidReader: LogReader = createDroidReader()
