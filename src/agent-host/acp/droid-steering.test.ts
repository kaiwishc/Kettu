// Factory Droid in-turn steering over ACP v1 (`agentCapabilities._meta.factory.promptWhileRunning`).

import {
  agent as v1Agent,
  methods as v1Methods,
  type PromptResponse,
} from '@agentclientprotocol/sdk/unstable'
import { threadFromSnapshot } from '@shared/thread'
import { describe, expect, it } from 'vitest'
import type { SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import { AcpConnection, inProcessTransport, type AcpHooks } from './connection'
import { DroidPromptChain, droidDeclaresPromptWhileRunning } from './droid-steering'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function noopTarget(): SessionTarget {
  const thread = threadFromSnapshot({
    session: {
      id: 'kettu-droid-steer',
      agentId: 'droid',
      projectPath: '/tmp',
      acpSessionId: 'droid-s1',
      status: 'ready',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  let seq = 0
  const scope = newTurnScope()
  return {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1_000,
      nextId: () => `e:${++seq}`,
      sessionIdFor: (id) => id,
    }),
    apply: () => {},
    requestPermission: () => Promise.resolve({ optionId: 'reject_once' }),
    send: () => {},
    startMode: () => null,
  }
}

function makeHooks(): AcpHooks {
  return {
    agentId: 'droid',
    name: 'Factory Droid',
    account: () => {},
    traffic: () => {},
    ignored: () => {},
    log: () => {},
  }
}

describe('droidDeclaresPromptWhileRunning', () => {
  it('returns true only when _meta.factory.promptWhileRunning is strictly true', () => {
    expect(droidDeclaresPromptWhileRunning({ factory: { promptWhileRunning: true } })).toBe(true)
    expect(droidDeclaresPromptWhileRunning({ factory: { promptWhileRunning: false } })).toBe(false)
    expect(droidDeclaresPromptWhileRunning({ factory: { promptWhileRunning: 'yes' } })).toBe(false)
    expect(droidDeclaresPromptWhileRunning({ factory: {} })).toBe(false)
    expect(droidDeclaresPromptWhileRunning(null)).toBe(false)
    expect(droidDeclaresPromptWhileRunning(undefined)).toBe(false)
  })
})

describe('DroidPromptChain', () => {
  it('injects without blocking on the first prompt and settles all prompts together', async () => {
    const first = deferred<PromptResponse>()
    const second = deferred<PromptResponse>()
    const chain = new DroidPromptChain(first.promise)
    const settled = chain.settle()

    // Droid keeps the initial prompt open; steer must return immediately without waiting.
    const outcome = chain.steer(() => second.promise)
    expect(outcome).toBe('injected')

    first.resolve({
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    })
    second.resolve({
      stopReason: 'end_turn',
      usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
    })

    const answer = await settled
    expect(answer.response.stopReason).toBe('end_turn')
    expect(answer.tokens).toEqual({
      total: 180,
      input: 150,
      output: 30,
      thought: null,
      cacheRead: null,
      cacheWrite: null,
    })
    // After settle completes, further steer calls ask Kettu to start a new prompt.
    expect(chain.steer(() => deferred<PromptResponse>().promise)).toBe('promptRequired')
  })

  it('propagates failure when the last prompt fails', async () => {
    const first = deferred<PromptResponse>()
    const second = deferred<PromptResponse>()
    const chain = new DroidPromptChain(first.promise)
    const settled = chain.settle()

    expect(chain.steer(() => second.promise)).toBe('injected')
    first.resolve({ stopReason: 'end_turn' })
    second.reject(new Error('stream aborted'))

    await expect(settled).rejects.toThrow('stream aborted')
  })
})

describe('AcpConnection Droid promptWhileRunning', () => {
  async function connectDroid(promptWhileRunning: boolean) {
    const prompts: {
      text: string
      gate: ReturnType<typeof deferred<PromptResponse>>
    }[] = []

    const app = v1Agent()
      .onRequest(v1Methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentInfo: { name: 'droid', version: '1.36.0' },
        agentCapabilities: {
          loadSession: true,
          _meta: promptWhileRunning ? { factory: { promptWhileRunning: true } } : {},
        },
      }))
      .onRequest(v1Methods.agent.session.new, () => ({ sessionId: 'droid-s1' }))
      .onRequest(v1Methods.agent.session.prompt, (ctx) => {
        const block = ctx.params.prompt[0]
        const text = block && 'text' in block ? block.text : ''
        const gate = deferred<PromptResponse>()
        prompts.push({ text, gate })
        return gate.promise
      })

    const conn = AcpConnection.connect(inProcessTransport(app), makeHooks())
    const init = await conn.initialize('1.0.0')
    return { conn, init, prompts }
  }

  it('advertises steering when Droid declares promptWhileRunning and steers in-flight turns', async () => {
    const { conn, init, prompts } = await connectDroid(true)
    try {
      expect(init.capabilities.steering).toBe(true)

      const opened = await conn.newSession('/tmp')
      conn.register(opened.sessionId, noopTarget())

      // Idle session returns promptRequired without sending a prompt.
      expect(await conn.steer(opened.sessionId, [{ type: 'text', text: 'idle' }])).toBe(
        'promptRequired',
      )
      expect(prompts).toHaveLength(0)

      // Start a running turn.
      const turn = conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
      await new Promise((r) => setTimeout(r, 10))
      expect(prompts).toHaveLength(1)
      expect(prompts[0]!.text).toBe('first')

      // Steer while the first prompt is still open; must resolve immediately as injected.
      const outcome = await conn.steer(opened.sessionId, [{ type: 'text', text: 'follow-up' }])
      expect(outcome).toBe('injected')
      await new Promise((r) => setTimeout(r, 10))
      expect(prompts).toHaveLength(2)
      expect(prompts[1]!.text).toBe('follow-up')

      // Resolve both prompts together (as Droid does when the turn completes).
      prompts[0]!.gate.resolve({ stopReason: 'end_turn' })
      prompts[1]!.gate.resolve({ stopReason: 'end_turn' })
      const result = await turn
      expect(result.stopReason).toBe('end_turn')

      // Once settled, steering returns promptRequired again.
      expect(await conn.steer(opened.sessionId, [{ type: 'text', text: 'after' }])).toBe(
        'promptRequired',
      )
    } finally {
      await conn.close()
    }
  })

  it('does not advertise steering when Droid omits promptWhileRunning', async () => {
    const { conn, init } = await connectDroid(false)
    try {
      expect(init.capabilities.steering).toBe(false)
    } finally {
      await conn.close()
    }
  })
})
