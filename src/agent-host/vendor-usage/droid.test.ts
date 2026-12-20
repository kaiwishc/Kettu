import { describe, expect, it, vi } from 'vitest'
import { FACTORY_ORIGINS, parseFactoryLimits, readFactoryLimits } from './droid'
import type { SignInPlace } from './stored-sign-in'

const NOW = Date.UTC(2026, 11, 20, 6, 0, 0)

function makePlace(overrides: Partial<SignInPlace> = {}): SignInPlace {
  return {
    env: {},
    home: '/home/user',
    platform: 'darwin',
    now: NOW,
    ...overrides,
  }
}

describe('Factory Droid vendor usage', () => {
  it('parses standard windows and extra usage balance', () => {
    const usage = parseFactoryLimits(
      {
        limits: {
          standard: {
            fiveHour: { usedPercent: 25, windowEnd: '2026-12-20T09:00:00Z' },
            weekly: { usedPercent: 40, windowEnd: '2026-12-25T00:00:00Z' },
            monthly: { usedPercent: 62.5, windowEnd: '2027-01-01T00:00:00Z' },
          },
        },
        extraUsageBalanceCents: 1250,
        extraUsageAllowed: true,
      },
      NOW,
    )
    expect(usage).not.toBeNull()
    expect(usage!.limits).toHaveLength(3)
    expect(usage!.limits.map((l) => [l.window, l.usedPercent])).toEqual([
      ['five_hour', 25],
      ['seven_day', 40],
      ['monthly', 62.5],
    ])
    expect(usage!.balances).toEqual([{ label: 'Extra usage', amount: 12.5, currency: 'USD' }])
  })

  it('returns null when neither windows nor extra usage balance are present', () => {
    expect(parseFactoryLimits({}, NOW)).toBeNull()
    expect(
      parseFactoryLimits({ extraUsageBalanceCents: 0, extraUsageAllowed: false }, NOW),
    ).toBeNull()
  })

  it('fails without making a network request when FACTORY_API_KEY is absent', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    await expect(readFactoryLimits(makePlace({ fetch }))).rejects.toThrow(/FACTORY_API_KEY/)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends FACTORY_API_KEY only to the listed Factory API origin with redirect error', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input))
      expect(FACTORY_ORIGINS).toContain(url.origin)
      expect(url.pathname).toBe('/api/billing/limits')
      expect(init?.redirect).toBe('error')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).toBe('Bearer fk-secret-usage')
      return new Response(
        JSON.stringify({
          limits: {
            standard: {
              fiveHour: { usedPercent: 10 },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const usage = await readFactoryLimits(
      makePlace({ env: { FACTORY_API_KEY: '  fk-secret-usage  ' }, fetch }),
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(usage.limits).toHaveLength(1)
    expect(usage.limits[0]?.window).toBe('five_hour')
  })

  it('does not leak the API key in errors when the endpoint rejects it', async () => {
    const secret = 'fk-must-not-leak-999'
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(`invalid token ${secret}`, { status: 401 }),
    )
    await expect(
      readFactoryLimits(makePlace({ env: { FACTORY_API_KEY: secret }, fetch })),
    ).rejects.toSatisfy((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error)
      return !msg.includes(secret) && /Factory Droid/i.test(msg)
    })
  })

  it('surfaces a clean unreachable UsageReadError on network failure or timeout', async () => {
    const secret = 'fk-network-secret'
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError(`fetch failed for ${secret}`)
    })
    await expect(
      readFactoryLimits(makePlace({ env: { FACTORY_API_KEY: secret }, fetch })),
    ).rejects.toSatisfy((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error)
      return !msg.includes(secret) && /Factory Droid/i.test(msg)
    })
  })

  it('surfaces HTTP status errors (429 / 503) and malformed JSON cleanly without leaking body', async () => {
    const secret = 'fk-http-secret'
    const rateLimited = vi.fn<typeof globalThis.fetch>(
      async () => new Response(`rate limit ${secret}`, { status: 429 }),
    )
    await expect(
      readFactoryLimits(makePlace({ env: { FACTORY_API_KEY: secret }, fetch: rateLimited })),
    ).rejects.toSatisfy((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error)
      return !msg.includes(secret) && msg.includes('429')
    })

    const badJson = vi.fn<typeof globalThis.fetch>(
      async () => new Response('<html>502 Bad Gateway</html>', { status: 200 }),
    )
    await expect(
      readFactoryLimits(makePlace({ env: { FACTORY_API_KEY: secret }, fetch: badJson })),
    ).rejects.toSatisfy((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error)
      return !msg.includes('<html>') && /Factory Droid/i.test(msg)
    })
  })
})
