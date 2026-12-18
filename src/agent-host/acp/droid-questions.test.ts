// Factory Droid's AskUser over ACP: its form elicitation as Kettu's question card, the answers as
// the form's content, and the generic MCP form it may forward as the elicitation card.

import {
  agent,
  methods,
  type AgentContext,
  type ClientCapabilities,
  type CreateElicitationResponse,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import {
  agent as v2Agent,
  methods as v2Methods,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type AgentId,
  type PendingQuestion,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import type { PermissionAnswer, PermissionRequest, SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import { AcpConnection, inProcessTransport, type AcpHooks } from './connection'
import { droidAskContent, parseDroidAskForm } from './droid-questions'
import { AcpV2Connection } from './v2/connection'

const SINGLE = {
  type: 'object',
  required: ['question_1'],
  properties: {
    question_1: {
      type: 'string',
      title: 'Preferred color',
      description: 'Which color do you prefer?',
      oneOf: [
        { const: 'option_0', title: 'Red', description: 'Warm' },
        { const: 'option_1', title: 'Blue' },
        { const: 'option_2', title: 'Green (Recommended)' },
        { const: 'other', title: 'Other answer' },
      ],
    },
    question_1_other: {
      type: 'string',
      title: 'Preferred color: Other answer',
      description: 'Your own answer',
    },
  },
}

const MULTI = {
  type: 'object',
  required: ['question_2'],
  properties: {
    question_2: {
      type: 'array',
      title: 'Preferred fruits',
      description: 'Which fruits do you like?',
      minItems: 1,
      uniqueItems: true,
      items: {
        anyOf: [
          { const: 'option_0', title: 'Apple' },
          { const: 'option_1', title: 'Pear' },
          { const: 'other', title: 'Other answer' },
        ],
      },
    },
    question_2_other: { type: 'string', title: 'Preferred fruits: Other answer' },
  },
}

const OPEN = {
  type: 'object',
  required: ['question_3'],
  properties: {
    question_3: {
      type: 'string',
      title: 'Release version',
      description: 'Which release version should we tag?',
      minLength: 1,
    },
  },
}

const NO_OTHER = {
  type: 'object',
  required: ['question_4'],
  properties: {
    question_4: {
      type: 'string',
      title: 'Database',
      oneOf: [
        { const: 'option_0', title: 'SQLite' },
        { const: 'option_1', title: 'PostgreSQL' },
      ],
    },
  },
}

const COMBINED = {
  type: 'object',
  required: ['question_1', 'question_2', 'question_3', 'question_4'],
  properties: {
    ...SINGLE.properties,
    ...MULTI.properties,
    ...OPEN.properties,
    ...NO_OTHER.properties,
  },
}

const GENERIC = {
  type: 'object',
  required: ['name', 'email'],
  properties: {
    name: { type: 'string', title: 'Name', minLength: 1 },
    email: { type: 'string', title: 'Email', format: 'email' },
  },
}

const CALL = {
  toolCallId: 'call_1',
  name: 'AskUser',
  status: 'in_progress',
  kind: 'other',
  title: 'Run AskUser',
}

describe("Droid's AskUser form", () => {
  it('reads a choice with its descriptions, a list, an open answer and a choice without own words', () => {
    const ask = parseDroidAskForm(COMBINED)
    expect(ask?.questions).toEqual<PendingQuestion[]>([
      {
        header: 'Preferred color',
        question: 'Which color do you prefer?',
        multiSelect: false,
        options: [
          { label: 'Red', description: 'Warm' },
          { label: 'Blue' },
          { label: 'Green (Recommended)' },
        ],
        allowsText: true,
        secret: false,
      },
      {
        header: 'Preferred fruits',
        question: 'Which fruits do you like?',
        multiSelect: true,
        options: [{ label: 'Apple' }, { label: 'Pear' }],
        allowsText: true,
        secret: false,
      },
      {
        header: 'Release version',
        question: 'Which release version should we tag?',
        multiSelect: false,
        options: [],
        allowsText: true,
        secret: false,
      },
      {
        header: '',
        question: 'Database',
        multiSelect: false,
        options: [{ label: 'SQLite' }, { label: 'PostgreSQL' }],
        allowsText: false,
        secret: false,
      },
    ])
  })

  it('orders question_1 through question_10 by number, not by property order', () => {
    const properties: Record<string, unknown> = {}
    for (let n = 10; n >= 1; n--) {
      properties[`question_${n}`] = {
        type: 'string',
        title: `Topic ${n}`,
        description: `Question ${n}?`,
        minLength: 1,
      }
    }
    const ask = parseDroidAskForm({ type: 'object', properties })
    expect(ask?.questions.map((question) => question.question)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Question ${index + 1}?`),
    )
  })

  it('reads no other shape', () => {
    const form = (properties: Record<string, unknown>, extra: object = {}) => ({
      type: 'object',
      properties,
      ...extra,
    })
    const plain = { type: 'string', title: 'Answer' }
    const choice = {
      type: 'string',
      title: 'Pick',
      oneOf: [{ const: 'option_0', title: 'One' }],
    }
    expect(parseDroidAskForm(null)).toBe(null)
    expect(parseDroidAskForm({ properties: { question_1: plain } })).toBe(null)
    expect(parseDroidAskForm(form({}))).toBe(null)
    expect(parseDroidAskForm(form({ name: plain }))).toBe(null)
    expect(parseDroidAskForm(form({ question_x: plain }))).toBe(null)
    expect(parseDroidAskForm(form({ question_1_other: plain }))).toBe(null)
    expect(parseDroidAskForm(form({ question_1: { type: 'number', title: 'Count' } }))).toBe(null)
    expect(parseDroidAskForm(form({ question_1: { ...choice, oneOf: [] } }))).toBe(null)
    expect(
      parseDroidAskForm(form({ question_1: { type: 'string', title: 'Pick', enum: ['a'] } })),
    ).toBe(null)
    expect(parseDroidAskForm(form({ question_1: { ...plain, title: '  ' } }))).toBe(null)
    expect(parseDroidAskForm(form({ question_1: { type: 'array', title: 'List' } }))).toBe(null)
    expect(
      parseDroidAskForm(
        form({ question_1: plain, question_1_other: { ...plain, title: 'Other' } }),
      ),
    ).toBe(null)
    expect(
      parseDroidAskForm(
        form({
          question_1: choice,
          question_1_other: { ...plain, title: 'Other' },
        }),
      ),
    ).toBe(null)
    expect(
      parseDroidAskForm(
        form({
          question_1: { type: 'string', title: 'Email', format: 'email' },
        }),
      ),
    ).toBe(null)
    expect(
      parseDroidAskForm(
        form({
          question_1: { type: 'string', title: 'Code', maxLength: 6 },
        }),
      ),
    ).toBe(null)
    expect(
      parseDroidAskForm(
        form({
          question_1: {
            type: 'array',
            title: 'Tags',
            maxItems: 2,
            items: { anyOf: [{ const: 'option_0', title: 'One' }] },
          },
        }),
      ),
    ).toBe(null)
    expect(
      parseDroidAskForm(
        form(
          {
            question_1: SINGLE.properties.question_1,
            question_1_other: SINGLE.properties.question_1_other,
          },
          { required: ['question_1', 'question_1_other'] },
        ),
      ),
    ).toBe(null)
    expect(
      parseDroidAskForm(
        form({
          question_1: plain,
          question_01: plain,
        }),
      ),
    ).toBe(null)
  })

  it('answers choices by value, lists in option order and own words in the other field', () => {
    const ask = parseDroidAskForm(COMBINED)!
    expect(
      droidAskContent(ask, [
        { question: 0, choices: [2] },
        { question: 1, choices: [1, 0, 1] },
        { question: 2, choices: [], text: ' v1.2 ' },
        { question: 3, choices: [1] },
      ]),
    ).toEqual({
      question_1: 'option_2',
      question_2: ['option_0', 'option_1'],
      question_3: 'v1.2',
      question_4: 'option_1',
    })
  })

  it('answers own words as the other sentinel and the text field', () => {
    const ask = parseDroidAskForm(COMBINED)!
    const base = [
      { question: 1, choices: [0] },
      { question: 2, choices: [], text: 'v1' },
      { question: 3, choices: [0] },
    ]
    expect(
      droidAskContent(ask, [{ question: 0, choices: [0], text: ' Purple ' }, ...base]),
    ).toEqual({
      question_1: 'other',
      question_1_other: 'Purple',
      question_2: ['option_0'],
      question_3: 'v1',
      question_4: 'option_0',
    })
    expect(
      droidAskContent(ask, [
        { question: 0, choices: [0] },
        { question: 1, choices: [0], text: 'Kiwi' },
        { question: 2, choices: [], text: 'v1' },
        { question: 3, choices: [0] },
      ]),
    ).toEqual({
      question_1: 'option_0',
      question_2: ['option_0', 'other'],
      question_2_other: 'Kiwi',
      question_3: 'v1',
      question_4: 'option_0',
    })
    expect(
      droidAskContent(ask, [
        { question: 0, choices: [0] },
        { question: 1, choices: [], text: 'Kiwi' },
        { question: 2, choices: [], text: 'v1' },
        { question: 3, choices: [0] },
      ]),
    ).toEqual({
      question_1: 'option_0',
      question_2: ['other'],
      question_2_other: 'Kiwi',
      question_3: 'v1',
      question_4: 'option_0',
    })
  })

  it('fills skipped required questions with (skipped) including all-skipped batches, and declines non-other or optional empty skips', () => {
    const ask = parseDroidAskForm(COMBINED)!
    // Skipping choice/multi/open questions that accept text keeps the rest of the batch alive.
    expect(
      droidAskContent(ask, [
        { question: 0, choices: [0] },
        { question: 3, choices: [1] },
      ]),
    ).toEqual({
      question_1: 'option_0',
      question_2: ['other'],
      question_2_other: '(skipped)',
      question_3: '(skipped)',
      question_4: 'option_1',
    })
    expect(
      droidAskContent(ask, [
        { question: 1, choices: [0] },
        { question: 2, choices: [], text: '   ' },
        { question: 3, choices: [0] },
      ]),
    ).toEqual({
      question_1: 'other',
      question_1_other: '(skipped)',
      question_2: ['option_0'],
      question_3: '(skipped)',
      question_4: 'option_0',
    })
    // Skipping every question in a batch where all required fields accept text/other fills (skipped)
    // so Droid continues the turn instead of aborting it.
    const allSkippable = parseDroidAskForm({
      type: 'object',
      required: ['question_1', 'question_2', 'question_3'],
      properties: {
        ...SINGLE.properties,
        ...MULTI.properties,
        ...OPEN.properties,
      },
    })!
    expect(droidAskContent(allSkippable, [])).toEqual({
      question_1: 'other',
      question_1_other: '(skipped)',
      question_2: ['other'],
      question_2_other: '(skipped)',
      question_3: '(skipped)',
    })
    // Skipping a required choice with no `_other` field cannot be represented, so the form declines.
    expect(
      droidAskContent(ask, [
        { question: 0, choices: [0] },
        { question: 1, choices: [0] },
        { question: 2, choices: [], text: 'v1' },
      ]),
    ).toBe(null)
    expect(droidAskContent(ask, [])).toBe(null)
    const optional = parseDroidAskForm({
      type: 'object',
      properties: { question_1: { type: 'string', title: 'Notes', minLength: 1 } },
    })!
    expect(droidAskContent(optional, [])).toBe(null)
    expect(droidAskContent(optional, [{ question: 0, choices: [], text: '  ' }])).toBe(null)
  })
})

interface Seen {
  capabilities: ClientCapabilities
  responses: CreateElicitationResponse[]
  errors: unknown[]
  ignored: Array<{ sessionId: string | null; reason: string }>
  logs: Array<{ level: string; message: string; data?: Record<string, unknown> }>
}

/** A fake Droid that asks `schema` in its one turn, with or without the call it belongs to. */
function connect(
  agentId: AgentId,
  {
    givesUp = false,
    schema = SINGLE as Record<string, unknown>,
    toolCallId = CALL.toolCallId as string | null,
  }: {
    givesUp?: boolean
    schema?: Record<string, unknown>
    toolCallId?: string | null
  } = {},
) {
  const seen: Seen = { capabilities: {}, responses: [], errors: [], ignored: [], logs: [] }
  const turn = async (client: AgentContext, sessionId: string) => {
    const update = (value: object) => ({ sessionId, update: value as SessionUpdate })
    if (toolCallId !== null) {
      await client.notify(
        methods.client.session.update,
        update({ sessionUpdate: 'tool_call', ...CALL }),
      )
    }
    const asked = client.request(methods.client.elicitation.create, {
      sessionId,
      ...(toolCallId !== null ? { toolCallId } : {}),
      mode: 'form',
      message: 'The agent has a question.',
      requestedSchema: schema,
    } as never)
    if (givesUp) {
      await client.notify(
        methods.client.session.update,
        update({ sessionUpdate: 'tool_call_update', ...CALL, status: 'failed' }),
      )
      seen.responses.push(await asked)
      return
    }
    try {
      seen.responses.push(await asked)
    } catch (error) {
      seen.errors.push(error)
    }
    if (toolCallId !== null) {
      await client.notify(
        methods.client.session.update,
        update({ sessionUpdate: 'tool_call_update', ...CALL, status: 'completed' }),
      )
    }
  }
  const app = agent({ name: 'droid-test' })
    .onRequest(methods.agent.initialize, (ctx) => {
      seen.capabilities = ctx.params.clientCapabilities ?? {}
      return {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: 'Factory Droid', version: '1.36.0' },
        authMethods: [],
      }
    })
    .onRequest(methods.agent.session.new, () => ({ sessionId: 's-1' }))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      await turn(ctx.client, ctx.params.sessionId)
      return { stopReason: 'end_turn' }
    })
  const hooks: AcpHooks = {
    agentId,
    name: 'Factory Droid',
    traffic: () => {},
    account: () => {},
    ignored: (sessionId, reason) => {
      seen.ignored.push({ sessionId, reason })
    },
    log: (level, message, data) => {
      seen.logs.push({ level, message, ...(data ? { data } : {}) })
    },
  }
  const connection = AcpConnection.connect(inProcessTransport(app), hooks)
  return { connection, seen }
}

/** A session whose card is answered by `answer`, recording the requests it was shown. */
function threadTarget(
  answer: (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionAnswer>,
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'droid',
      projectPath: '/tmp/droid-probe',
      acpSessionId: 's-1',
      status: 'running',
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
  let n = 0
  const scope = newTurnScope()
  const requests: PermissionRequest[] = []
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 5_000,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (request, signal) => {
      requests.push(request)
      target.apply(request.output)
      return answer(request, signal)
    },
    send: () => {},
    startMode: () => null,
  }
  return { target, requests, tools: () => threadEntries(thread).filter((e) => e.kind === 'tool') }
}

async function ask(
  agentId: AgentId,
  answer: (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionAnswer>,
  options: {
    givesUp?: boolean
    schema?: Record<string, unknown>
    toolCallId?: string | null
  } = {},
) {
  const { connection, seen } = connect(agentId, options)
  await connection.initialize('1.0.0')
  const { sessionId } = await connection.newSession('/tmp/droid-probe')
  const session = threadTarget(answer)
  connection.register(sessionId, session.target)
  await connection.prompt(sessionId, [{ type: 'text', text: 'ask me' }])
  connection.close()
  return { seen, ...session }
}

describe("Droid's questions in the question card", () => {
  it('tells Droid, including its added agents, that Kettu takes forms', async () => {
    for (const agentId of ['droid', 'droid~work'] as const) {
      const { connection, seen } = connect(agentId)
      await connection.initialize('1.0.0')
      expect(seen.capabilities.elicitation).toEqual({ form: {}, url: {} })
      connection.close()
    }
    const { connection, seen } = connect('gemini')
    await connection.initialize('1.0.0')
    expect(seen.capabilities.elicitation).toEqual({ url: {} })
    connection.close()
  })

  it('shows a single-select question and accepts the chosen value', async () => {
    const { seen, requests, tools } = await ask('droid', async () => ({
      answers: [{ question: 0, choices: [1] }],
    }))
    expect(requests).toHaveLength(1)
    expect(requests[0]!.toolCallId).toBe('call_1')
    expect(requests[0]!.questions).toEqual<PendingQuestion[]>([
      {
        header: 'Preferred color',
        question: 'Which color do you prefer?',
        multiSelect: false,
        options: [
          { label: 'Red', description: 'Warm' },
          { label: 'Blue' },
          { label: 'Green (Recommended)' },
        ],
        allowsText: true,
        secret: false,
      },
    ])
    // A client that shows no questions gets the first one's choices, and Something else.
    expect(requests[0]!.options.map((option) => [option.id, option.kind])).toEqual([
      ['answer:0', 'allow_once'],
      ['answer:1', 'allow_once'],
      ['answer:2', 'allow_once'],
      ['other', 'reject_once'],
    ])
    expect(seen.responses).toEqual([{ action: 'accept', content: { question_1: 'option_1' } }])
    const rows = tools() as ToolEntry[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      title: 'Run AskUser',
      question: 'Which color do you prefer?',
      toolKind: 'other',
      status: 'completed',
    })
  })

  it('accepts a list with the user own words as the other sentinel', async () => {
    const { seen } = await ask(
      'droid',
      async () => ({ answers: [{ question: 0, choices: [0], text: ' Kiwi ' }] }),
      { schema: MULTI },
    )
    expect(seen.responses).toEqual([
      {
        action: 'accept',
        content: { question_2: ['option_0', 'other'], question_2_other: 'Kiwi' },
      },
    ])
  })

  it('shows an open-ended question and accepts its text', async () => {
    const { seen, requests } = await ask(
      'droid',
      async () => ({ answers: [{ question: 0, choices: [], text: ' v1.2.3 ' }] }),
      { schema: OPEN },
    )
    expect(requests[0]!.questions).toEqual<PendingQuestion[]>([
      {
        header: 'Release version',
        question: 'Which release version should we tag?',
        multiSelect: false,
        options: [],
        allowsText: true,
        secret: false,
      },
    ])
    expect(requests[0]!.options.map((option) => option.id)).toEqual(['other'])
    expect(seen.responses).toEqual([{ action: 'accept', content: { question_3: 'v1.2.3' } }])
  })

  it('keeps a batch in numeric order', async () => {
    const two = {
      type: 'object',
      required: ['question_2', 'question_10'],
      properties: {
        question_10: {
          type: 'string',
          title: 'Ten',
          description: 'Question ten?',
          minLength: 1,
        },
        question_2: { type: 'string', title: 'Two', description: 'Question two?', minLength: 1 },
      },
    }
    const { seen, requests } = await ask(
      'droid',
      async () => ({
        answers: [
          { question: 0, choices: [], text: 'two' },
          { question: 1, choices: [], text: 'ten' },
        ],
      }),
      { schema: two },
    )
    expect(requests[0]!.questions!.map((question) => question.question)).toEqual([
      'Question two?',
      'Question ten?',
    ])
    expect(seen.responses).toEqual([
      { action: 'accept', content: { question_2: 'two', question_10: 'ten' } },
    ])
  })

  it('shows a generic MCP form Droid forwards in the elicitation card', async () => {
    const { seen, requests, tools } = await ask(
      'droid',
      async (request) => {
        expect(request.elicitation).toMatchObject({ kind: 'form', server: 'Factory Droid' })
        return { values: { name: 'Ada', email: 'ada@example.com' } }
      },
      { schema: GENERIC, toolCallId: null },
    )
    expect(requests).toHaveLength(1)
    expect(requests[0]!.toolCallId).toBe('droid-elicit-1')
    expect(seen.ignored).toEqual([])
    expect(seen.responses).toEqual([
      { action: 'accept', content: { name: 'Ada', email: 'ada@example.com' } },
    ])
    const rows = tools() as ToolEntry[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      elicitation: { server: 'Factory Droid', kind: 'form' },
      status: 'completed',
    })
  })

  it('accepts a skipped single question with (skipped) so Droid continues the turn', async () => {
    const { seen } = await ask('droid', async () => ({ answers: [] }))
    expect(seen.responses).toEqual([
      {
        action: 'accept',
        content: { question_1: 'other', question_1_other: '(skipped)' },
      },
    ])
  })

  it('declines a skipped required choice with no _other field and logs it', async () => {
    const { seen } = await ask('droid', async () => ({ answers: [] }), { schema: NO_OTHER })
    expect(seen.responses).toEqual([{ action: 'decline' }])
    expect(seen.logs).toContainEqual(
      expect.objectContaining({
        level: 'info',
        message: expect.stringContaining('submitted without answers'),
        data: { sessionId: 's-1' },
      }),
    )
  })

  it('cancels a request the host cancelled or Droid withdrew', async () => {
    const cancelled = await ask('droid', async () => 'cancelled')
    expect(cancelled.seen.responses).toEqual([{ action: 'cancel' }])
    const withdrawn = await ask('droid', async () => {
      throw new Error('withdrawn')
    })
    expect(withdrawn.seen.responses).toEqual([{ action: 'cancel' }])
  })

  it('withdraws the card once Droid ends the call without the answer', async () => {
    let withdrawn = false
    const { seen, tools } = await ask(
      'droid',
      (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              withdrawn = true
              reject(signal.reason)
            },
            { once: true },
          )
        }),
      { givesUp: true },
    )
    expect(withdrawn).toBe(true)
    expect(seen.responses).toEqual([{ action: 'cancel' }])
    const rows = tools() as ToolEntry[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'failed' })
  })

  it('falls back to the elicitation card for question_<N> fields with format constraints', async () => {
    const emailForm = {
      type: 'object',
      required: ['question_1'],
      properties: {
        question_1: { type: 'string', title: 'Email', format: 'email' },
      },
    }
    const { seen, requests } = await ask(
      'droid',
      async (request) => {
        expect(request.questions).toBeUndefined()
        expect(request.elicitation).toMatchObject({
          kind: 'form',
          fields: [{ key: 'question_1', type: 'text', format: 'email', required: true }],
        })
        return { values: { question_1: 'ada@example.com' } }
      },
      { schema: emailForm },
    )
    expect(requests).toHaveLength(1)
    expect(seen.responses).toEqual([
      { action: 'accept', content: { question_1: 'ada@example.com' } },
    ])
  })

  it('still opens a sign-in page for a URL elicitation', async () => {
    const opened: string[] = []
    let answer: CreateElicitationResponse | null = null
    const app = agent({ name: 'droid-sign-in' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: 'Factory Droid', version: '1.36.0' },
        authMethods: [],
      }))
      .onRequest(methods.agent.authenticate, async (ctx) => {
        answer = await ctx.client.request(methods.client.elicitation.create, {
          mode: 'url',
          requestId: ctx.requestId,
          elicitationId: 'el_1',
          message: 'Sign in to Factory',
          url: 'https://app.factory.ai/device?code=ABCD-EFGH',
        })
        return {}
      })
    const connection = AcpConnection.connect(inProcessTransport(app), {
      agentId: 'droid',
      name: 'Factory Droid',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    await connection.initialize('1.0.0')
    await connection.authenticate('device-pairing', {
      openLink: (url) => opened.push(url),
      signal: new AbortController().signal,
    })
    expect(opened).toEqual(['https://app.factory.ai/device?code=ABCD-EFGH'])
    expect(answer).toEqual({ action: 'accept' })
    connection.close()
  })
})

describe("Droid's questions over ACP v2", () => {
  it('advertises forms and opens the question card', async () => {
    let capabilities: Record<string, unknown> | null = null
    let answer: unknown = null
    const app = v2Agent({ name: 'Factory Droid' })
      .onRequest(v2Methods.agent.initialize, (ctx) => {
        capabilities = ctx.params.capabilities as Record<string, unknown>
        return {
          protocolVersion: 2,
          info: { name: 'Factory Droid', version: '1.36.0' },
          capabilities: { session: {} },
        }
      })
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        const messageId = 'msg-ask-1'
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            answer = await ctx.client.request(v2Methods.client.elicitation.create, {
              sessionId: 's1',
              mode: 'form',
              toolCallId: 'ask-1',
              message: 'Choose a color',
              requestedSchema: SINGLE,
            } as never)
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId }
      })

    const asked: PermissionRequest[] = []
    const session = threadTarget(async (request) => {
      asked.push(request)
      return { answers: [{ question: 0, choices: [1] }] }
    })
    const hooks: AcpHooks = {
      agentId: 'droid',
      name: 'Factory Droid',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    }
    const connection = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await connection.initialize('1.0.0')
    expect(capabilities).toMatchObject({ elicitation: { form: {}, url: {} } })
    const { sessionId } = await connection.newSession('/repo')
    connection.register(sessionId, session.target)
    const result = await connection.prompt(sessionId, [{ type: 'text', text: 'ask me' }])
    expect(result.stopReason).toBe('end_turn')
    expect(asked).toHaveLength(1)
    expect(asked[0]?.questions?.[0]?.question).toBe('Which color do you prefer?')
    expect(answer).toEqual({ action: 'accept', content: { question_1: 'option_1' } })
    connection.close()
  })

  it('falls back to the elicitation card and declines missing required answers over ACP v2', async () => {
    const answers: unknown[] = []
    const app = v2Agent({ name: 'Factory Droid' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Factory Droid', version: '1.36.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            answers.push(
              await ctx.client.request(v2Methods.client.elicitation.create, {
                sessionId: 's1',
                mode: 'form',
                message: 'Generic form',
                requestedSchema: GENERIC,
              } as never),
            )
            answers.push(
              await ctx.client.request(v2Methods.client.elicitation.create, {
                sessionId: 's1',
                mode: 'form',
                toolCallId: 'ask-partial',
                message: 'Batch questions',
                requestedSchema: COMBINED,
              } as never),
            )
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: 'msg-ask-2' }
      })

    let callIndex = 0
    const session = threadTarget(async (request) => {
      callIndex++
      if (callIndex === 1) {
        expect(request.elicitation).toMatchObject({ kind: 'form', server: 'Factory Droid' })
        return { values: { name: 'Ada', email: 'ada@example.com' } }
      }
      // Answer only question 0 (leaving question 3, which has no `_other`, skipped) so it declines.
      return { answers: [{ question: 0, choices: [0] }] }
    })
    const connection = AcpV2Connection.connect(inProcessTransport(app), {
      agentId: 'droid',
      name: 'Factory Droid',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    await connection.initialize('1.0.0')
    const { sessionId } = await connection.newSession('/repo')
    connection.register(sessionId, session.target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'ask me' }])
    expect(answers).toEqual([
      { action: 'accept', content: { name: 'Ada', email: 'ada@example.com' } },
      { action: 'decline' },
    ])
    connection.close()
  })
})
