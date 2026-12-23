import { describe, expect, it, vi } from 'vitest'

import { CommandQueue } from './command-queue.js'

describe('commandQueue', () => {
  it('sends changes made at the same time together', async () => {
    const send = vi.fn(async () => {})
    const queue = new CommandQueue<{ mode: string, heat: number }>(5, send)

    await Promise.all([
      queue.request({ mode: 'Heat' }),
      queue.request({ heat: 2000 }),
    ])

    expect(send.mock.calls).toEqual([
      [
        { mode: 'Heat', heat: 2000 },
      ],
    ])
    expect(queue.busy).toBe(false)
  })

  it('fails every change in a request Resideo refuses, and none after it', async () => {
    const send = vi.fn(async () => {}).mockRejectedValueOnce(new Error('refused'))
    const queue = new CommandQueue<{ mode: string, heat: number }>(5, send)

    const results = await Promise.allSettled([
      queue.request({ mode: 'Heat' }),
      queue.request({ heat: 2000 }),
    ])
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected'])

    await queue.request({ mode: 'Cool' })
    expect(send).toHaveBeenLastCalledWith({ mode: 'Cool' })
  })

  it('waits for one request before it sends the next', async () => {
    const order: string[] = []
    const queue = new CommandQueue<{ mode: string }>(1, async ({ mode }) => {
      order.push(`start ${mode}`)
      await new Promise(resolve => setTimeout(resolve, mode === 'Heat'
        ? 30
        : 1))
      order.push(`end ${mode}`)
    })

    const first = queue.request({ mode: 'Heat' })
    await vi.waitFor(() => expect(order).toEqual(['start Heat']), { interval: 1 })
    await Promise.all([
      first,
      queue.request({ mode: 'Cool' }),
    ])

    expect(order).toEqual([
      'start Heat',
      'end Heat',
      'start Cool',
      'end Cool',
    ])
  })
})
