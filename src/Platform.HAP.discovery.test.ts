/* eslint-disable antfu/no-import-dist, antfu/no-import-node-modules-by-path --
 * Homebridge's package has no other way to its own API class, which gives these
 * tests real HomeKit accessories */
import type { Logging } from 'homebridge'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js'
import { ResideoPlatform } from './Platform.HAP.js'

const leak = {
  deviceID: 'leak-1',
  deviceClass: 'LeakDetector',
  deviceType: 'Water Leak Detector',
  userDefinedDeviceName: 'Bathroom',
  waterPresent: true,
  hasDeviceCheckedIn: true,
  batteryRemaining: 80,
  currentSensorReadings: { temperature: 21.5, humidity: 48 },
}

const t9 = {
  deviceID: 'LCC-9',
  deviceClass: 'Thermostat',
  deviceType: 'Thermostat',
  deviceModel: 'T9-T10',
  userDefinedDeviceName: 'Lounge',
  firmware: '1.0.0',
  units: 'Celsius',
  indoorTemperature: 20,
  allowedModes: ['Heat', 'Off', 'Cool', 'Auto'],
  changeableValues: { mode: 'Heat', heatSetpoint: 20, coolSetpoint: 25 },
  operationStatus: { mode: 'Heat' },
  groups: [
    { id: 0 },
  ],
}

const rooms = {
  rooms: [
    {
      id: 5,
      accessories: [
        {
          accessoryId: 1,
          accessoryAttribute: {
            type: 'IndoorAirSensor',
            name: 'Bedroom',
            model: '4352',
            serialNumber: 'S1',
            softwareRevision: '1.0',
          },
          accessoryValue: {
            indoorTemperature: 20,
            indoorHumidity: 50,
            batteryStatus: 'Ok',
          },
        },
      ],
    },
  ],
}

function unreachable() {
  throw new Error('connect ENETUNREACH')
}

function says(status: number) {
  return () => {
    throw Object.assign(new Error(`Request failed with status code ${status}`), { status })
  }
}

let api: HomebridgeAPI

/** The plugin with this account, and what Resideo answers. Every answer can change later. */
function plugin(devices: Record<string, unknown>[] = [leak], credentials: Record<string, string> = {}) {
  api = new HomebridgeAPI()
  const added: string[] = []
  api.on('registerPlatformAccessories' as any, (accessories: any[]) => {
    added.push(...accessories.map(({ displayName }) => displayName))
  })
  const log = {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }
  const platform = new ResideoPlatform(log as unknown as Logging, {
    platform: 'Resideo',
    name: 'Resideo',
    credentials: {
      consumerKey: 'key',
      consumerSecret: 'secret',
      refreshToken: 'refresh',
      ...credentials,
    },
    options: { refreshRate: 86400 },
  } as any, api)
  const answers = {
    token: (): any => ({ access_token: 'access', refresh_token: 'refresh' }),
    locations: (): any => [
      { locationID: 1, name: 'Home', devices },
    ],
    rooms: (): any => structuredClone(rooms),
  }
  const post = vi.spyOn(platform.httpClient, 'post').mockImplementation(async () => ({
    data: answers.token(),
  }) as any)
  const get = vi.spyOn(platform.httpClient, 'get').mockImplementation(async (url: string) => ({
    data: url.endsWith('/locations')
      ? answers.locations()
      : url.endsWith('/rooms')
        ? answers.rooms()
        : devices.find(({ deviceID }) => url.endsWith(String(deviceID))),
  }) as any)
  return {
    platform,
    log,
    answers,
    added,
    post,
    asked: (end: string) => get.mock.calls.filter(([url]) => url.endsWith(end)).length,
    launch: async () => {
      api.signalFinished()
      await vi.advanceTimersByTimeAsync(10)
    },
  }
}

const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  api.signalShutdown()
  vi.useRealTimers()
})

describe('looking for the devices again', () => {
  it('finds them once the internet is back after a power cut', async () => {
    const { answers, added, launch } = plugin()
    const token = answers.token
    answers.token = unreachable
    await launch()
    expect(added).toEqual([])

    answers.token = token
    await seconds(30)

    expect(added).toEqual(['Bathroom'])
  })

  it('finds them when only the list of devices failed at first', async () => {
    const { answers, added, asked, launch } = plugin()
    const locations = answers.locations
    answers.locations = says(503)
    await launch()
    expect(added).toEqual([])

    answers.locations = locations
    await seconds(30)
    expect(added).toEqual(['Bathroom'])

    await seconds(3600)
    expect(asked('/locations')).toBe(2)
  })

  it('waits longer each time, up to five minutes', async () => {
    const { answers, post, launch } = plugin()
    const start = Date.now()
    const times: number[] = []
    post.mockImplementation(async () => {
      times.push(Math.round((Date.now() - start) / 1000))
      return unreachable()
    })
    answers.token = unreachable

    await launch()
    await seconds(1100)

    expect(times).toEqual([0, 30, 90, 210, 450, 750, 1050])
  })

  it.each([400, 401, 403, 429])('only asks every ten minutes after Resideo refused the login with %i', async (status) => {
    const { answers, post, log, launch } = plugin()
    answers.token = says(status)

    await launch()
    await seconds(3590)

    expect(post).toHaveBeenCalledTimes(6)
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('link your Resideo account again'))
  })

  it('does not ask often without a consumer secret either', async () => {
    const { post, log, launch } = plugin([leak], { consumerSecret: '' })

    await launch()
    await seconds(590)

    expect(post).not.toHaveBeenCalled()
    expect(log.warn.mock.calls.filter(([line]) => line.includes('re-link'))).toHaveLength(1)
  })

  it('ends when Homebridge shuts down', async () => {
    const { answers, post, launch } = plugin()
    answers.token = unreachable
    await launch()

    api.signalShutdown()
    await seconds(3600)

    expect(post).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('starts nothing when Homebridge shuts down while Resideo answers', async () => {
    const { platform, added, launch } = plugin()
    vi.spyOn(platform, 'discoverlocations').mockImplementation(async () => {
      api.signalShutdown()
      return [
        {
          locationID: 1,
          name: 'Home',
          devices: [leak],
        },
      ] as any
    })

    await launch()

    expect(added).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('adds the rooms later when only those failed, and leaves the rest alone', async () => {
    const { answers, added, asked, launch } = plugin([leak, t9])
    const { rooms } = answers
    answers.rooms = says(503)
    await launch()
    expect(added).toEqual(['Bathroom', 'Lounge'])

    answers.rooms = rooms
    await seconds(30)

    expect(added).toEqual(['Bathroom', 'Lounge', 'Bedroom'])
    // Set up twice, each would ask for its status twice
    expect(asked('/leak-1')).toBe(1)
    expect(asked('/LCC-9')).toBe(1)
  })

  it('sets up the other devices when one of them fails', async () => {
    const { platform, added, asked, launch } = plugin([t9, leak])
    vi.spyOn(platform as any, 'createThermostat').mockRejectedValue(new Error('broken'))

    await launch()
    await seconds(3600)

    expect(added).toContain('Bathroom')
    expect(asked('/locations')).toBe(1)
  })
})

describe('a restored accessory', () => {
  /** An accessory from the last run, when the leak was not there yet */
  function restored(platform: ResideoPlatform, { hap } = api) {
    const accessory = new api.platformAccessory('Bathroom', hap.uuid.generate('leak-1-LeakDetector'))
    const sensor = accessory.addService(hap.Service.LeakSensor, 'Bathroom Leak Sensor')
    sensor.updateCharacteristic(hap.Characteristic.LeakDetected, 0)
    // As a valve has it, to have something to change
    const valve = accessory.addService(hap.Service.Valve)
    valve.updateCharacteristic(hap.Characteristic.Active, 0)
    platform.configureAccessory(accessory as any)
    // What HomeKit asks for and sends, from an iPhone
    const phone = {} as any
    return {
      name: () => sensor.getCharacteristic(hap.Characteristic.Name).handleGetRequest(phone),
      leak: () => sensor.getCharacteristic(hap.Characteristic.LeakDetected).handleGetRequest(phone),
      battery: () => accessory.getService(hap.Service.Battery)!.getCharacteristic(hap.Characteristic.StatusLowBattery).handleGetRequest(phone),
      isOpen: () => valve.getCharacteristic(hap.Characteristic.Active).handleGetRequest(phone),
      open: () => valve.getCharacteristic(hap.Characteristic.Active).handleSetRequest(1, phone),
    }
  }

  const NO_RESPONSE = -70402

  it('says no response instead of its old values, until its device is found', async () => {
    const { platform, answers, launch } = plugin()
    const { locations } = answers
    answers.locations = unreachable
    const { name, leak, battery, isOpen, open } = restored(platform)

    await launch()
    await expect(leak()).rejects.toBe(NO_RESPONSE)
    await expect(isOpen()).rejects.toBe(NO_RESPONSE)
    await expect(open()).rejects.toBe(NO_RESPONSE)
    expect(await name()).toBe('Bathroom Leak Sensor')

    answers.locations = locations
    await seconds(30)
    expect(await leak()).toBe(1)
    expect(await battery()).toBe(0)
    // Whatever the device does not bring works as before
    expect(await isOpen()).toBe(0)
    await expect(open()).resolves.toBeUndefined()
  })

  it('stays, also when its device is not found', async () => {
    const { platform, launch } = plugin([])
    const removed = vi.fn()
    api.on('unregisterPlatformAccessories' as any, removed)
    const { leak } = restored(platform)

    await launch()

    await expect(leak()).rejects.toBe(NO_RESPONSE)
    expect(removed).not.toHaveBeenCalled()
  })
})

describe('the tokens', () => {
  it('stay when Resideo sends no new ones, so a later request can still work', async () => {
    const { platform, answers, launch } = plugin()
    await launch()
    answers.token = () => ({})

    await platform.getAccessToken()

    expect(platform.config.credentials).toMatchObject({ accessToken: 'access', refreshToken: 'refresh' })
  })

  it('are only asked for once when several devices need them at the same time', async () => {
    const { platform, post } = plugin()

    await Promise.all([
      platform.refreshAccessToken(),
      platform.refreshAccessToken(),
    ])

    expect(post).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
  })
})
