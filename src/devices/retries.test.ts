/* eslint-disable antfu/no-import-dist, antfu/no-import-node-modules-by-path --
 * Homebridge's package has no other way to its own API class, which gives these
 * tests real HomeKit accessories */
import type { ResideoPlatform } from '../Platform.HAP.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HomebridgeAPI } from '../../node_modules/homebridge/dist/api.js'
import { LeakSensor } from './leaksensors.js'
import { RoomSensors } from './roomsensors.js'
import { RoomSensorThermostat } from './roomsensorthermostats.js'
import { Thermostats } from './thermostats.js'
import { Valve } from './valve.js'

const location = { locationID: 1 } as any

const settings = {
  deviceID: 'device-1',
  deviceType: 'Test',
  retry: true,
  maxRetries: 3,
  delayBetweenRetries: 5,
  // Long enough for only the first status request and its retries to count
  refreshRate: 86400,
  pushRate: 0.1,
}

const thermostat = {
  ...settings,
  deviceClass: 'Thermostat',
  deviceModel: 'T9-T10',
  units: 'Celsius',
  allowedModes: ['Heat', 'Off', 'Cool'],
  changeableValues: { mode: 'Heat', heatSetpoint: 20, coolSetpoint: 25 },
  settings: { fan: {} },
}

const sensor = {
  accessoryId: 1,
  roomId: 5,
  accessoryAttribute: {
    type: 'IndoorAirSensor',
    name: 'Bedroom',
    model: '4352',
    serialNumber: 'S1',
    softwareRevision: '1.0',
  },
  accessoryValue: {},
} as any

const group = { id: 0 } as any

type Device = LeakSensor | RoomSensors | RoomSensorThermostat | Thermostats | Valve

const builders: Record<string, (platform: ResideoPlatform, accessory: any) => Device> = {
  'thermostat': (platform, accessory) => new Thermostats(platform, accessory, location, structuredClone(thermostat) as any),
  'leak sensor': (platform, accessory) => new LeakSensor(platform, accessory, location, { ...settings, deviceClass: 'LeakDetector' } as any),
  'room sensor': (platform, accessory) => new RoomSensors(platform, accessory, location, structuredClone(thermostat) as any, sensor, group),
  'room sensor thermostat': (platform, accessory) => new RoomSensorThermostat(platform, accessory, location, structuredClone(thermostat) as any, sensor, group),
  'valve': (platform, accessory) => new Valve(platform, accessory, location, { ...settings, deviceClass: 'ShutoffValve' } as any),
}

let device: Device | undefined

/** A device while Resideo cannot be reached, and every request it makes */
async function duringOutage(name: string) {
  const api = new HomebridgeAPI()
  const refused = async () => {
    await new Promise(resolve => setTimeout(resolve, 10))
    throw new Error('connect ECONNREFUSED')
  }
  const get = vi.fn(refused)
  const post = vi.fn(refused)
  const platform = {
    api,
    config: { options: {} },
    platformLogging: 'none',
    version: '1.0.0',
    log: {},
    httpClient: {
      get,
      post,
      put: vi.fn(refused),
    },
    getCurrentSensorData: get,
    refreshAccessToken: vi.fn(),
  } as unknown as ResideoPlatform
  const accessory = new api.platformAccessory(name, api.hap.uuid.generate(name))
  accessory.context.model = 'Test'
  accessory.context.deviceID = 'device-1'
  device = builders[name](platform, accessory)
  await vi.advanceTimersByTimeAsync(20)
  return { device: device as any, get, post }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  device?.shutdown()
  vi.useRealTimers()
})

describe.each(Object.keys(builders))('a %s with retry on, while Resideo cannot be reached', (name) => {
  it('asks for the status again only as often as set', async () => {
    const { get } = await duringOutage(name)
    expect(get).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(get).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(get).toHaveBeenCalledTimes(4)
  })

  it('does not add up the retries of two status requests', async () => {
    const { device, get } = await duringOutage(name)
    void device.refreshStatus()
    await vi.advanceTimersByTimeAsync(20)
    expect(get).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(5000)
    expect(get).toHaveBeenCalledTimes(3)
  })

  it('stops when Homebridge shuts down', async () => {
    const { device, get } = await duringOutage(name)

    device.shutdown()
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)

    expect(get).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe.each(['thermostat', 'room sensor thermostat'])('a change of a %s with retry on, while Resideo cannot be reached', (name) => {
  it('is sent again only as often as set', async () => {
    const { device, post } = await duringOutage(name)

    await device.setTargetTemperature(21)
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)

    expect(post).toHaveBeenCalledTimes(4)
  })

  it('starts nothing new after Homebridge shut down', async () => {
    const { device, post } = await duringOutage(name)

    await device.setTargetTemperature(21)
    device.shutdown()
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)

    expect(post).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
