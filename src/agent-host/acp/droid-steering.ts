// Factory Droid's in-turn steering over ACP v1 (`agentCapabilities._meta.factory.promptWhileRunning`).
// Unlike agy (which immediately ends the prior `session/prompt` when a new one arrives), Droid
// keeps every in-flight `session/prompt` open until the entire turn completes and then resolves
// them all together with `end_turn`. Kettu tracks all prompts sent during the turn in a chain:
// `steer()` dispatches the follow-up `session/prompt` immediately without blocking on the prior
// prompt, and `settle()` awaits every prompt in the turn and aggregates their usage.

import type { PromptResponse } from '@agentclientprotocol/sdk/unstable'
import type { TokenTotals } from '@shared/thread'
import type { ModelTokens } from '../connection'
import { addTokenTotals } from '../session-updates'
import { addModels, type ChainAnswer } from './agy-steering'
import { mapModelUsage, mapTokenTotals } from './mapper'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True when Droid advertises `agentCapabilities._meta.factory.promptWhileRunning === true`. */
export function droidDeclaresPromptWhileRunning(meta: unknown): boolean {
  if (!isRecord(meta)) return false
  const factory = meta.factory
  return isRecord(factory) && factory.promptWhileRunning === true
}

/**
 * Tracks a running Factory Droid turn and any follow-up `session/prompt` requests injected into it.
 */
export class DroidPromptChain {
  private readonly steered: Promise<PromptResponse>[] = []
  private done = false

  constructor(private readonly first: Promise<PromptResponse>) {
    this.first.catch(() => {})
  }

  /**
   * Injects a follow-up `session/prompt` into the running turn. Returns `promptRequired` if the
   * turn has already settled; otherwise dispatches immediately and returns `injected`.
   */
  steer(send: () => Promise<PromptResponse>): 'injected' | 'promptRequired' {
    if (this.done) return 'promptRequired'
    const sent = send()
    sent.catch(() => {})
    this.steered.push(sent)
    return 'injected'
  }

  /**
   * Waits for the initial prompt and all steered follow-up prompts to finish, returning the last
   * response and summed token/model usage. Fails only if the last settled prompt failed.
   */
  async settle(): Promise<ChainAnswer> {
    let answered: PromptResponse | null = null
    let failure: { error: unknown } | null = null
    let tokens: TokenTotals | null = null
    let models: ModelTokens[] = []
    let current: Promise<PromptResponse> | undefined = this.first
    try {
      while (current) {
        try {
          const response: PromptResponse = await current
          answered = response
          failure = null
          const turn = mapTokenTotals(response.usage)
          if (turn) tokens = addTokenTotals(tokens, turn)
          models = addModels(models, mapModelUsage(response._meta))
        } catch (error) {
          failure = { error }
        }
        current = this.steered.shift()
      }
    } finally {
      this.done = true
    }
    if (failure) throw failure.error
    return { response: answered!, tokens, models }
  }
}
