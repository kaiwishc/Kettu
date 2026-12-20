import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelRequestsOverview } from '@shared/model-requests'
import { droidModelRequests, readDroidSessionUsageSnapshot } from './droid'
import type { ModelRequestsReader, RequestsTarget } from './reader'

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-droid-requests-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeFallback(summaryOverride?: ModelRequestsOverview | null): ModelRequestsReader {
  return {
    page: vi.fn(async () => ({ source: 'acp' as const, turns: [], before: null })),
    raw: vi.fn(async () => ({ records: [{ ok: true }], folded: false })),
    summary: vi.fn(async () =>
      summaryOverride === undefined
        ? {
            source: 'acp' as const,
            requests: 0,
            costUsd: null,
            tokens: null,
            system: null,
            turns: null,
          }
        : summaryOverride,
    ),
  }
}

function makeTarget(overrides: Partial<RequestsTarget> = {}): RequestsTarget {
  return {
    agentId: 'droid',
    cwd: '/Users/dev/project',
    acpSessionId: 'sess-abc-123',
    configDir: null,
    parentAcpSessionId: null,
    ...overrides,
  }
}

describe('droidModelRequests', () => {
  it('summarizes tokens, modelCalls, and estimated cost from .settings.json and delegates page/raw', async () => {
    const home = await makeTempDir()
    const slugDir = path.join(home, '.factory', 'sessions', '-Users-dev-project')
    await mkdir(slugDir, { recursive: true })
    await writeFile(
      path.join(slugDir, 'sess-abc-123.settings.json'),
      JSON.stringify({
        model: 'claude-sonnet-4-5-20250929',
        tokenUsage: {
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 500,
          cacheCreationTokens: 100,
          thinkingTokens: 40,
          factoryCredits: 99999,
          byModel: {
            'claude-sonnet-4-5-20250929': {
              inputTokens: 1000,
              outputTokens: 200,
              cacheReadTokens: 500,
              cacheCreationTokens: 100,
              thinkingTokens: 40,
              modelCalls: 3,
            },
          },
        },
      }),
    )

    const fallback = makeFallback()
    const reader = droidModelRequests({ home, fallback })
    const summary = await reader.summary(makeTarget())
    expect(summary).toMatchObject({
      source: 'acp',
      requests: 3,
      tokens: {
        input: 1000,
        cacheRead: 500,
        cacheWrite: 100,
        cacheWrite1h: null,
        output: 200,
        reasoning: 40,
      },
      system: null,
      turns: null,
    })
    expect(typeof summary?.costUsd).toBe('number')
    expect(summary!.costUsd!).toBeGreaterThan(0)
    expect(fallback.summary).not.toHaveBeenCalled()

    // Without a sibling .jsonl file, page and raw delegate to the ACP fallback.
    await reader.page(makeTarget(), null)
    await reader.raw(makeTarget(), '0-1', false)
    expect(fallback.page).toHaveBeenCalledTimes(1)
    expect(fallback.raw).toHaveBeenCalledTimes(1)
  })

  it('parses per-call requests, thinking, tool_use/tool_result, and raw ranges from .jsonl', async () => {
    const home = await makeTempDir()
    const slugDir = path.join(home, '.factory', 'sessions', '-Users-dev-project')
    await mkdir(slugDir, { recursive: true })
    const jsonlLines = [
      JSON.stringify({ type: 'session_start', id: 'sess-abc-123', cwd: '/Users/dev/project' }),
      JSON.stringify({
        type: 'message',
        id: 'ctx-1',
        timestamp: '2026-12-20T09:46:13.000Z',
        message: {
          role: 'user',
          visibility: 'llm_only',
          content: [{ type: 'text', text: '<system-reminder>tools</system-reminder>' }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-1',
        timestamp: '2026-12-20T09:46:13.500Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Check main.py' }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-1',
        timestamp: '2026-12-20T09:46:15.000Z',
        message: {
          role: 'assistant',
          modelId: 'deepseek-v4.1-flash-1017',
          reasoningEffort: 'low',
          apiProvider: 'baseten',
          content: [
            { type: 'thinking', thinking: 'Let me inspect main.py.' },
            { type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: 'main.py' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-2',
        timestamp: '2026-12-20T09:46:15.100Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'print("hi")' }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-2',
        timestamp: '2026-12-20T09:46:16.500Z',
        message: {
          role: 'assistant',
          modelId: 'deepseek-v4.1-flash-1017',
          content: [{ type: 'text', text: 'main.py prints hi.' }],
        },
      }),
    ]
    await writeFile(path.join(slugDir, 'sess-abc-123.jsonl'), `${jsonlLines.join('\n')}\n`, 'utf8')
    await writeFile(
      path.join(slugDir, 'sess-abc-123.settings.json'),
      JSON.stringify({
        model: 'deepseek-v4.1-flash-1017',
        tokenUsage: {
          inputTokens: 500,
          outputTokens: 100,
          byModel: {
            'deepseek-v4.1-flash-1017': { inputTokens: 500, outputTokens: 100, modelCalls: 2 },
          },
        },
      }),
      'utf8',
    )

    const fallback = makeFallback()
    const reader = droidModelRequests({ home, fallback })

    const summary = await reader.summary(makeTarget())
    expect(summary?.source).toBe('droid')
    expect(summary?.requests).toBe(2)

    const page = await reader.page(makeTarget(), null)
    expect(page?.source).toBe('droid')
    expect(page?.turns).toHaveLength(1)
    const turn = page!.turns[0]!
    expect(turn.prompt).toBe('Check main.py')
    expect(turn.requests).toHaveLength(2)

    const [req1, req2] = turn.requests
    expect(req1!.model).toBe('deepseek-v4.1-flash-1017')
    expect(req1!.params).toEqual([
      { name: 'reasoning', value: 'low' },
      { name: 'provider', value: 'baseten' },
    ])
    expect(req1!.actions).toEqual([
      { kind: 'thinking', label: 'thinking', count: 1 },
      { kind: 'read', label: 'Read', count: 1 },
    ])
    expect(req1!.sent).toMatchObject([{ kind: 'prompt', preview: 'Check main.py' }])
    expect(req1!.received).toMatchObject([
      { kind: 'thinking', label: 'thinking' },
      { kind: 'tool-call', label: 'Read' },
    ])

    expect(req2!.sent).toMatchObject([
      { kind: 'tool-result', label: 'Read', preview: 'print("hi")' },
    ])
    expect(req2!.actions).toEqual([{ kind: 'reply', label: 'reply', count: 1 }])

    const raw = await reader.raw(makeTarget(), req1!.raw!, false)
    expect(raw.records).toHaveLength(2)
    expect(fallback.page).not.toHaveBeenCalled()
    expect(fallback.raw).not.toHaveBeenCalled()
  })

  it('reads cumulative tokens and estimated cost snapshot for session-family rollups without double-counting thinking', async () => {
    const home = await makeTempDir()
    const slugDir = path.join(home, '.factory', 'sessions', '-Users-dev-project')
    await mkdir(slugDir, { recursive: true })
    await writeFile(
      path.join(slugDir, 'sess-abc-123.settings.json'),
      JSON.stringify({
        model: 'claude-sonnet-4-5-20250929',
        tokenUsage: {
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 500,
          cacheCreationTokens: 100,
          thinkingTokens: 40,
          byModel: {
            'claude-sonnet-4-5-20250929': {
              inputTokens: 1000,
              outputTokens: 200,
              cacheReadTokens: 500,
              cacheCreationTokens: 100,
              thinkingTokens: 40,
              modelCalls: 2,
            },
          },
        },
      }),
      'utf8',
    )

    const snapshot = await readDroidSessionUsageSnapshot({
      home,
      cwd: '/Users/dev/project',
      acpSessionId: 'sess-abc-123',
    })
    expect(snapshot).not.toBeNull()
    expect(snapshot!.totals).toEqual({
      total: 1800,
      input: 1000,
      output: 200,
      thought: 40,
      cacheRead: 500,
      cacheWrite: 100,
    })
    expect(snapshot!.costUsd).toBeGreaterThan(0)

    const blocked = await readDroidSessionUsageSnapshot({
      home,
      cwd: '/Users/dev/project',
      acpSessionId: '../escape',
    })
    expect(blocked).toBeNull()
  })

  it('rejects path traversal and auth* acpSessionId values by falling back cleanly', async () => {
    const home = await makeTempDir()
    await mkdir(path.join(home, '.factory', 'sessions', '-Users-dev-project'), { recursive: true })
    await writeFile(
      path.join(home, '.factory', 'escape.settings.json'),
      JSON.stringify({ tokenUsage: { inputTokens: 999, outputTokens: 999 } }),
    )
    const fallback = makeFallback()
    const reader = droidModelRequests({ home, fallback })

    for (const badId of ['../escape', '../../etc/passwd', 'a/b', 'a\\b', 'auth-profile', '']) {
      await reader.summary(makeTarget({ acpSessionId: badId }))
    }
    expect(fallback.summary).toHaveBeenCalledTimes(6)
  })

  it('falls back when the session file is missing', async () => {
    const home = await makeTempDir()
    const fallbackSummary: ModelRequestsOverview = {
      source: 'acp',
      requests: 2,
      costUsd: null,
      tokens: null,
      system: null,
      turns: null,
    }
    const fallback = makeFallback(fallbackSummary)
    const reader = droidModelRequests({ home, fallback })
    expect(await reader.summary(makeTarget({ acpSessionId: 'missing-session' }))).toEqual(
      fallbackSummary,
    )
    expect(fallback.summary).toHaveBeenCalledTimes(1)
  })
})
