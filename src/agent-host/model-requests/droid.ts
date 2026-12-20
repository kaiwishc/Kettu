// Reads Factory Droid session request history from `~/.factory/sessions/<slug>/<sessionId>.jsonl`
// (each model round-trip, thinking block, and tool_use/tool_result) together with session-level
// token, request-count, and estimated cost totals from the sibling `<sessionId>.settings.json`.
// Falls back to the in-memory ACP reader when no on-disk session file exists yet.

import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  REQUESTS_PAGE,
  utf8Length,
  type ModelRequest,
  type ModelRequestsOverview,
  type RequestActionKind,
  type RequestParam,
  type RequestPart,
  type RequestTokens,
  type RequestTurn,
} from '@shared/model-requests'
import type { Platform } from '@shared/platform'
import type { TokenTotals } from '@shared/thread'
import { fileSource } from '../usage/lines'
import { estimateRowCost } from '../usage/model'
import { withoutKettu } from './acp-messages'
import {
  arr,
  decodeRanges,
  emptyTokens,
  encodeRanges,
  obj,
  preview,
  str,
  summarizeActions,
  time,
  type TranscriptLine,
} from './claude-transcript'
import { parseLines, readPageFrom, type PageRules } from './pages'
import { readRanges, type ModelRequestsReader, type RequestsTarget } from './reader'

const SETTINGS_SUFFIX = '.settings.json'
const JSONL_SUFFIX = '.jsonl'
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ASSISTANT_MARKER = Buffer.from('"role":"assistant"')
const USER_MARKER = Buffer.from('"role":"user"')
const TOOL_RESULT_MARKER = Buffer.from('"tool_result"')
const LLM_ONLY_MARKER = Buffer.from('"visibility":"llm_only"')

const TOOL_KINDS: Readonly<Record<string, RequestActionKind>> = {
  Read: 'read',
  LS: 'read',
  Grep: 'search',
  Glob: 'search',
  Edit: 'edit',
  Create: 'edit',
  Write: 'edit',
  ApplyPatch: 'edit',
  MultiEdit: 'edit',
  Execute: 'run',
  Bash: 'run',
  WebSearch: 'web',
  FetchUrl: 'web',
  Task: 'agent',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null
}

function count(value: unknown): number {
  return nonNegInt(value) ?? 0
}

function isSafeSessionId(sessionId: string): boolean {
  if (!SAFE_SESSION_ID.test(sessionId)) return false
  if (sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) return false
  if (sessionId.toLowerCase().startsWith('auth')) return false
  return true
}

function cwdSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]+/g, '-')
}

function isWithinRoot(root: string, candidate: string, platform: Platform): boolean {
  const resolvedRoot = path.resolve(root)
  const resolvedCandidate = path.resolve(candidate)
  if (platform === 'win32') {
    const r = resolvedRoot.toLowerCase()
    const c = resolvedCandidate.toLowerCase()
    return c.startsWith(r + path.sep)
  }
  return resolvedCandidate.startsWith(resolvedRoot + path.sep)
}

async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

async function locateSessionFile(
  sessionsRoot: string,
  target: RequestsTarget,
  suffix: string,
  platform: Platform,
): Promise<string | null> {
  const sessionId = target.acpSessionId
  if (!isSafeSessionId(sessionId)) return null
  const fileName = `${sessionId}${suffix}`

  if (target.cwd) {
    const candidate = path.join(sessionsRoot, cwdSlug(target.cwd), fileName)
    if (isWithinRoot(sessionsRoot, candidate, platform) && (await isRegularFile(candidate))) {
      return candidate
    }
  }

  const dirs = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => [])
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue
    const candidate = path.join(sessionsRoot, dir.name, fileName)
    if (!isWithinRoot(sessionsRoot, candidate, platform)) continue
    if (await isRegularFile(candidate)) return candidate
  }
  return null
}

function estimateBucketCost(model: string, bucket: Record<string, unknown>): number | null {
  return estimateRowCost({
    model,
    input: count(bucket.inputTokens),
    // Droid's `outputTokens` already includes `thinkingTokens`; keep reasoning null so pricing
    // never charges thinking tokens twice.
    output: count(bucket.outputTokens),
    reasoning: null,
    cacheRead: count(bucket.cacheReadTokens),
    cacheWrite: count(bucket.cacheCreationTokens),
    cacheWrite1h: 0,
    cost: null,
  }).costUsd
}

function parseDroidSummary(text: string, source: 'droid' | 'acp'): ModelRequestsOverview | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const tokenUsage = isRecord(parsed.tokenUsage) ? parsed.tokenUsage : null
  if (!tokenUsage) return null

  const input = nonNegInt(tokenUsage.inputTokens)
  const cacheRead = nonNegInt(tokenUsage.cacheReadTokens)
  const cacheWrite = nonNegInt(tokenUsage.cacheCreationTokens)
  const output = nonNegInt(tokenUsage.outputTokens)
  const reasoning = nonNegInt(tokenUsage.thinkingTokens)

  const byModel = isRecord(tokenUsage.byModel) ? tokenUsage.byModel : null
  let requests: number | null = null
  let costUsd: number | null = null

  if (byModel && Object.keys(byModel).length > 0) {
    let callSum = 0
    let sawCalls = false
    let costSum = 0
    let sawCost = false
    for (const [model, value] of Object.entries(byModel)) {
      if (!isRecord(value)) continue
      const calls = nonNegInt(value.modelCalls)
      if (calls !== null) {
        callSum += calls
        sawCalls = true
      }
      const bucketCost = estimateBucketCost(model, value)
      if (bucketCost !== null) {
        costSum += bucketCost
        sawCost = true
      }
    }
    if (sawCalls) requests = callSum
    if (sawCost) costUsd = costSum
  } else if (typeof parsed.model === 'string' && parsed.model.trim()) {
    costUsd = estimateBucketCost(parsed.model, tokenUsage)
  }

  const totalTokens = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (output ?? 0)
  if (totalTokens === 0 && (requests === null || requests === 0)) return null

  const tokens: RequestTokens = {
    input,
    cacheRead,
    cacheWrite,
    cacheWrite1h: null,
    output,
    reasoning: reasoning !== null && reasoning > 0 ? reasoning : null,
  }

  return {
    source,
    requests,
    costUsd,
    tokens,
    system: null,
    turns: null,
  }
}

function droidRules(): PageRules {
  let requests = 0
  return {
    add(line) {
      if (line.indexOf(ASSISTANT_MARKER) >= 0) requests++
    },
    enough: () => requests >= REQUESTS_PAGE,
    turnStart: (line) =>
      line.indexOf(USER_MARKER) >= 0 &&
      line.indexOf(TOOL_RESULT_MARKER) < 0 &&
      line.indexOf(LLM_ONLY_MARKER) < 0,
    requestEnd: (line) => line.indexOf(ASSISTANT_MARKER) >= 0,
  }
}

function formatInput(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        const rec = obj(item)
        if (!rec) return typeof item === 'string' ? item : ''
        return str(rec.text) ?? formatInput(rec)
      })
      .filter(Boolean)
      .join('\n')
  }
  return formatInput(content)
}

function isSystemReminder(text: string): boolean {
  return text.trimStart().startsWith('<system-reminder>')
}

/** Parses Droid session JSONL lines into turns and per-model-call requests with tool details. */
export function parseDroidTranscript(lines: readonly TranscriptLine[]): RequestTurn[] {
  const turns: RequestTurn[] = []
  const toolNames = new Map<string, string>()

  let currentTurn: RequestTurn | null = null
  let pendingSent: RequestPart[] = []
  let pendingRanges: [number, number][] = []
  let pendingSentAt: number | null = null

  const createTurn = (id: string, prompt: string, startedAt: number | null): RequestTurn => {
    const turn: RequestTurn = { id, index: null, prompt, startedAt, requests: [] }
    turns.push(turn)
    return turn
  }

  for (const line of lines) {
    const rec = line.record
    if (rec.type !== 'message') continue
    const msg = obj(rec.message)
    if (!msg) continue
    const role = str(msg.role)
    const at = time(rec.timestamp)
    const content = arr(msg.content)

    if (role === 'user') {
      if (str(msg.visibility) === 'llm_only') continue
      const toolResults = content.filter((b) => str(obj(b)?.type) === 'tool_result')
      if (toolResults.length > 0) {
        pendingRanges.push([line.start, line.end])
        if (pendingSentAt === null && at !== null) pendingSentAt = at
        for (const item of toolResults) {
          const block = obj(item)
          if (!block) continue
          const toolUseId = str(block.tool_use_id)
          const label = (toolUseId && toolNames.get(toolUseId)) || 'tool_result'
          const text = toolResultText(block.content)
          pendingSent.push({
            kind: 'tool-result',
            label,
            preview: preview(text),
            bytes: utf8Length(text),
            ...(block.is_error === true ? { error: true } : {}),
          })
        }
        continue
      }

      const userParts: RequestPart[] = []
      const promptChunks: string[] = []
      for (const item of content) {
        const block = obj(item)
        if (!block) continue
        const kind = str(block.type)
        if (kind === 'text') {
          const rawText = str(block.text) ?? ''
          if (!rawText.trim() || isSystemReminder(rawText)) continue
          const cleaned = withoutKettu(rawText).trim()
          const shown = cleaned || rawText.trim()
          promptChunks.push(shown)
          userParts.push({
            kind: 'prompt',
            label: 'prompt',
            preview: preview(shown),
            bytes: utf8Length(rawText),
          })
        } else if (kind === 'image' || kind === 'document') {
          userParts.push({
            kind: 'attachment',
            label: kind,
            preview: kind,
            bytes: null,
          })
        }
      }
      if (userParts.length === 0) continue
      const promptText = promptChunks.join('\n').trim()
      if (!currentTurn || currentTurn.requests.length > 0) {
        currentTurn = createTurn(str(rec.id) ?? `droid-turn-${line.start}`, preview(promptText), at)
        pendingSent = [...userParts]
        pendingRanges = [[line.start, line.end]]
        pendingSentAt = at
      } else {
        if (!currentTurn.prompt && promptText) currentTurn.prompt = preview(promptText)
        pendingSent.push(...userParts)
        pendingRanges.push([line.start, line.end])
        if (pendingSentAt === null && at !== null) pendingSentAt = at
      }
      continue
    }

    if (role !== 'assistant') continue

    if (!currentTurn) {
      currentTurn = createTurn(str(rec.id) ?? `droid-turn-${line.start}`, '', pendingSentAt ?? at)
    }
    const turn = currentTurn
    const received: RequestPart[] = []
    const actionItems: { kind: RequestActionKind; label: string }[] = []

    for (const item of content) {
      const block = obj(item)
      if (!block) continue
      const kind = str(block.type)
      if (kind === 'thinking') {
        const thought = str(block.thinking) ?? ''
        if (!thought.trim()) continue
        received.push({
          kind: 'thinking',
          label: 'thinking',
          preview: preview(thought),
          bytes: utf8Length(thought),
        })
        actionItems.push({ kind: 'thinking', label: 'thinking' })
      } else if (kind === 'text') {
        const text = str(block.text) ?? ''
        if (!text.trim()) continue
        received.push({
          kind: 'text',
          label: 'text',
          preview: preview(text),
          bytes: utf8Length(text),
        })
        actionItems.push({ kind: 'reply', label: 'reply' })
      } else if (kind === 'tool_use') {
        const name = str(block.name) ?? 'tool'
        const toolId = str(block.id)
        if (toolId) toolNames.set(toolId, name)
        const args = formatInput(block.input)
        received.push({
          kind: 'tool-call',
          label: name,
          preview: preview(args),
          bytes: args ? utf8Length(args) : null,
        })
        actionItems.push({ kind: TOOL_KINDS[name] ?? 'tool', label: name })
      }
    }

    const params: RequestParam[] = []
    const effort = str(msg.reasoningEffort)
    if (effort && effort !== 'none') params.push({ name: 'reasoning', value: effort })
    const provider = str(msg.apiProvider)
    if (provider) params.push({ name: 'provider', value: provider })

    const ranges: [number, number][] = [...pendingRanges, [line.start, line.end]]
    const request: ModelRequest = {
      id: str(rec.id) ?? `droid-${line.start}`,
      turnId: turn.id,
      sentAt: pendingSentAt,
      endedAt: at,
      model: str(msg.modelId),
      params,
      requestId: str(msg.openaiMessageId),
      stop: null,
      tokens: emptyTokens(),
      actions: summarizeActions(actionItems),
      sent: pendingSent,
      received,
      kept: null,
      added: pendingSent.length > 0 ? pendingSent.length : null,
      status: 'done',
      error: null,
      records: ranges.length,
      raw: encodeRanges(ranges),
    }
    turn.requests.push(request)
    pendingSent = []
    pendingRanges = []
    pendingSentAt = null
  }

  return turns.filter((turn) => turn.requests.length > 0)
}

export interface DroidSessionUsageSnapshot {
  totals: TokenTotals
  costUsd: number | null
}

/**
 * Reads a Factory Droid session's cumulative tokens and API-estimated cost from its on-disk
 * `.settings.json` without mutating `usage.db` (used for session-family usage rollups).
 */
export async function readDroidSessionUsageSnapshot(options: {
  home?: string
  platform?: Platform
  cwd: string
  acpSessionId: string
}): Promise<DroidSessionUsageSnapshot | null> {
  const home = options.home ?? os.homedir()
  const platform = options.platform ?? (process.platform as Platform)
  const sessionsRoot = path.join(home, '.factory', 'sessions')
  const file = await locateSessionFile(
    sessionsRoot,
    {
      agentId: 'droid',
      cwd: options.cwd,
      acpSessionId: options.acpSessionId,
      configDir: null,
      parentAcpSessionId: null,
    },
    SETTINGS_SUFFIX,
    platform,
  )
  if (!file) return null
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return null
  }
  const overview = parseDroidSummary(text, 'droid')
  if (!overview?.tokens) return null
  const input = overview.tokens.input ?? 0
  const output = overview.tokens.output ?? 0
  const cacheRead = overview.tokens.cacheRead
  const cacheWrite = overview.tokens.cacheWrite
  const total = input + output + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (total <= 0) return null
  return {
    totals: {
      total,
      input,
      output,
      thought: overview.tokens.reasoning,
      cacheRead,
      cacheWrite,
    },
    costUsd: overview.costUsd,
  }
}

export function droidModelRequests(options: {
  home?: string
  platform?: Platform
  fallback: ModelRequestsReader
}): ModelRequestsReader {
  const home = options.home ?? os.homedir()
  const platform = options.platform ?? (process.platform as Platform)
  const sessionsRoot = path.join(home, '.factory', 'sessions')

  return {
    async page(target, before) {
      const jsonlFile = await locateSessionFile(sessionsRoot, target, JSONL_SUFFIX, platform)
      if (!jsonlFile) return options.fallback.page(target, before)
      let size: number
      try {
        size = (await stat(jsonlFile)).size
      } catch {
        return options.fallback.page(target, before)
      }
      const end = before === null ? size : Number(before)
      if (!Number.isInteger(end) || end < 0 || end > size) {
        return { source: 'droid', turns: [], before: null }
      }
      const { lines, from } = await readPageFrom(fileSource(jsonlFile, size), end, droidRules())
      const turns = parseDroidTranscript(parseLines(lines))
      if (turns.length === 0 && before === null) {
        const fb = await options.fallback.page(target, before)
        if (fb && fb.turns.length > 0) return fb
      }
      return {
        source: 'droid',
        turns,
        before: from > 0 ? String(from) : null,
      }
    },

    async raw(target, raw, full) {
      if (decodeRanges(raw)) {
        const jsonlFile = await locateSessionFile(sessionsRoot, target, JSONL_SUFFIX, platform)
        if (jsonlFile) {
          const { size } = await stat(jsonlFile)
          return readRanges(fileSource(jsonlFile, size), raw, full)
        }
      }
      return options.fallback.raw(target, raw, full)
    },

    async summary(target) {
      const [settingsFile, jsonlFile] = await Promise.all([
        locateSessionFile(sessionsRoot, target, SETTINGS_SUFFIX, platform),
        locateSessionFile(sessionsRoot, target, JSONL_SUFFIX, platform),
      ])
      const source: 'droid' | 'acp' = jsonlFile ? 'droid' : 'acp'
      if (settingsFile) {
        try {
          const text = await readFile(settingsFile, 'utf8')
          const parsed = parseDroidSummary(text, source)
          if (parsed) return parsed
        } catch {
          // Fall through to jsonl-only overview or ACP fallback.
        }
      }
      if (jsonlFile) {
        return {
          source: 'droid',
          requests: null,
          costUsd: null,
          tokens: null,
          system: null,
          turns: null,
        }
      }
      return options.fallback.summary(target)
    },
  }
}
