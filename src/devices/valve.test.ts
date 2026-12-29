/* eslint-disable antfu/no-import-dist, antfu/no-import-node-modules-by-path --
 * Homebridge's package has no other way to its own API class, which gives these
 * tests real HomeKit accessories */
import type { ResideoPlatform } from '../Platform.HAP.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HomebridgeAPI } from '../../node_modules/homebridge/dist/api.js'
import { Valve } from './valve.js'

const OPEN = 1
const CLOSED = 0
const NO_RESPONSE = -70402

let valve: Valve

/** An open valve in HomeKit, and the requests it makes to Resideo */
async function openValve(valveStatus: string | undefined = 'Open', found: object = {}) {
  const api = new HomebridgeAPI()
  const get = vi.fn(async () => 'silent' in found
    ? new Promise<never>(() => {})
    : ({
        data: {
          actuatorValve: { valveStatus },
        },
      }))
  const post = vi.fn().mockResolvedValue({ data: {} })
  const platform = {
    api,
    config: { options: {} },
    platformLogging: 'none',
    version: '1.0.0',
    log: {},
    httpClient: { get, post },
  } as unknown as ResideoPlatform
  const accessory = new api.platformAccessory('Main Valve', api.hap.uuid.generate('valve-1'))
  accessory.context.model = 'Test'
  accessory.context.deviceID = 'valve-1'
  valve = new Valve(platform, accessory as any, { locationID: 1 } as any, {
    deviceID: 'valve-1',
    deviceClass: 'ShutoffValve',
    deviceType: 'Test',
    refreshRate: 86400,
    ...found,
  } as any)
  await vi.advanceTimersByTimeAsync(0)
  const active = accessory.getService(api.hap.Service.Valve)!.getCharacteristic(api.hap.Characteristic.Active)
  return {
    post,
    read: () => active.handleGetRequest(),
    /** What HomeKit gets back for a command: nothing, or an error code */
    write: async (value: number) => {
      const answer = active.handleSetRequest(value).then(() => 'done', error => error)
      await vi.advanceTimersByTimeAsync(1000)
      return await answer
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  valve.shutdown()
  vi.useRealTimers()
})

describe('a shutoff valve in HomeKit', () => {
  it('closes', async () => {
    const { post, read, write } = await openValve()

    expect(await write(CLOSED)).toBe('done')

    expect(post.mock.calls.map(([, body]) => body)).toEqual([
      { state: 'closed' },
    ])
    expect(await read()).toBe(CLOSED)
  })

  it('says so when it could not be closed, and stays open', async () => {
    const { post, read, write } = await openValve()
    post.mockRejectedValue(new Error('connect ECONNREFUSED'))

    expect(await write(CLOSED)).toBe(NO_RESPONSE)

    expect(await read()).toBe(OPEN)
  })

  it('answers a command which still waits when Homebridge shuts down', async () => {
    const { post, write } = await openValve()

    const answer = write(CLOSED)
    valve.shutdown()

    expect(await answer).toBe(NO_RESPONSE)
    expect(post).not.toHaveBeenCalled()
  })

  it.each([
    ['closed', 'Closed', CLOSED],
    ['closed', 'close', CLOSED],
    ['open', 'Open', OPEN],
    ['open', 'open', OPEN],
    ['open while it could not close', 'notClose', OPEN],
    ['open while it closes', 'closing', OPEN],
    ['no response when Resideo does not know it', 'unknown', NO_RESPONSE],
    ['no response when Resideo leaves the state out', '', NO_RESPONSE],
  ])('shows %s for %j', async (_, status, shown) => {
    const { read } = await openValve(status)

    expect(await read().catch(error => error)).toBe(shown)
  })

  it('shows the state from the device list until Resideo answers', async () => {
    const { read } = await openValve('Closed', {
      actuatorValve: { valveStatus: 'Open' },
      silent: true,
    })

    expect(await read()).toBe(OPEN)
  })
})
