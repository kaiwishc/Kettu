import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { keepsNewer } from '../rows'
import { createDroidReader } from './droid'

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-droid-usage-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeContext(home: string, extraPaths?: string[]) {
  const cursors = new Map<string, FileCursor>()
  const stored = new Map<string, UsageRow>()
  const commits: UsageRow[][] = []
  const context: ScanContext = {
    env: {},
    home,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    signal: new AbortController().signal,
    ...(extraPaths ? { extraPaths } : {}),
    cursor: (id) => cursors.get(id) ?? null,
    commit: (rows, cursor) => {
      commits.push(rows)
      cursors.set(cursor.id, cursor)
      for (const row of rows) {
        const prev = stored.get(row.key)
        if (!prev || keepsNewer(prev, row)) stored.set(row.key, row)
      }
    },
    plan: () => {},
    done: () => {},
    log: () => {},
  }
  return { context, cursors, stored, commits }
}

describe('droidReader', () => {
  it('parses per-model tokenUsage, extracts cwd from jsonl first line, skips auth*, and leaves reasoning/cost null', async () => {
    const home = await makeTempDir()
    const slugDir = path.join(home, '.factory', 'sessions', '-Users-dev-proj')
    await mkdir(slugDir, { recursive: true })

    await writeFile(
      path.join(slugDir, 'auth.settings.json'),
      JSON.stringify({ tokenUsage: { inputTokens: 999, outputTokens: 999 } }),
    )
    const settingsFile = path.join(slugDir, 'sess-1.settings.json')
    await writeFile(
      settingsFile,
      JSON.stringify({
        model: 'claude-sonnet-4-5-20250929',
        tokenUsage: {
          inputTokens: 1200,
          outputTokens: 300,
          cacheReadTokens: 400,
          cacheCreationTokens: 50,
          thinkingTokens: 80,
          factoryCredits: 9999,
          byModel: {
            'claude-sonnet-4-5-20250929': {
              inputTokens: 1000,
              outputTokens: 250,
              cacheReadTokens: 400,
              cacheCreationTokens: 50,
              thinkingTokens: 80,
              factoryCredits: 9000,
              modelCalls: 2,
            },
            'claude-haiku-4-5-20251001': {
              inputTokens: 200,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
              thinkingTokens: 0,
              factoryCredits: 999,
              modelCalls: 1,
            },
          },
        },
      }),
    )
    await writeFile(
      path.join(slugDir, 'sess-1.jsonl'),
      `${JSON.stringify({ type: 'session_start', cwd: '/Users/dev/proj' })}\n{"type":"message","text":"ignored"}\n`,
    )

    const reader = createDroidReader()
    const state = makeContext(home)
    expect(await reader.scan(state.context)).toBe(true)

    const rows = [...state.stored.values()].sort((a, b) => a.model.localeCompare(b.model))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      key: 'droid:sess-1:claude-haiku-4-5',
      source: 'log',
      agentId: 'droid',
      sessionId: 'sess-1',
      project: '/Users/dev/proj',
      input: 200,
      output: 50,
      reasoning: null,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      cost: null,
      turn: 0,
    })
    expect(rows[1]).toMatchObject({
      key: 'droid:sess-1:claude-sonnet-4-5',
      source: 'log',
      agentId: 'droid',
      sessionId: 'sess-1',
      project: '/Users/dev/proj',
      input: 1000,
      output: 250,
      reasoning: null,
      cacheRead: 400,
      cacheWrite: 50,
      cacheWrite1h: 0,
      cost: null,
      turn: 1,
    })
  })

  it('replaces snapshot rows idempotently when counts grow without double-counting', async () => {
    const home = await makeTempDir()
    const slugDir = path.join(home, '.factory', 'sessions', '-repo')
    await mkdir(slugDir, { recursive: true })
    const settingsFile = path.join(slugDir, 'sess-grow.settings.json')

    await writeFile(
      settingsFile,
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      }),
    )
    const reader = createDroidReader()
    const state = makeContext(home)
    await reader.scan(state.context)
    expect(state.stored.get('droid:sess-grow:claude-sonnet-4-5')).toMatchObject({
      input: 100,
      output: 20,
    })

    // Second scan without changes commits nothing new.
    const commitsAfterFirst = state.commits.length
    await reader.scan(state.context)
    expect(state.commits.length).toBe(commitsAfterFirst)

    // Growing snapshot overwrites rather than adding.
    await writeFile(
      settingsFile,
      JSON.stringify({
        model: 'claude-sonnet-4-5',
        tokenUsage: {
          inputTokens: 250,
          outputTokens: 90,
          cacheReadTokens: 30,
          cacheCreationTokens: 0,
        },
      }),
    )
    await reader.scan(state.context)
    expect(state.stored.get('droid:sess-grow:claude-sonnet-4-5')).toMatchObject({
      input: 250,
      output: 90,
      cacheRead: 30,
    })
  })

  it('returns false when no Droid sessions directory exists', async () => {
    const home = await makeTempDir()
    const reader = createDroidReader()
    const state = makeContext(home)
    expect(await reader.scan(state.context)).toBe(false)
  })
})
