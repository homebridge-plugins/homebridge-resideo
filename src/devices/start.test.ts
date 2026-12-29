/* eslint-disable antfu/no-import-dist, antfu/no-import-node-modules-by-path --
 * Homebridge's package has no other way to its own API class, which gives these
 * tests real HomeKit accessories */
import type { ResideoPlatform } from '../Platform.HAP.js'
import type { deviceBase } from './device.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HomebridgeAPI } from '../../node_modules/homebridge/dist/api.js'
import { LeakSensor } from './leaksensors.js'
import { RoomSensors } from './roomsensors.js'
import { RoomSensorThermostat } from './roomsensorthermostats.js'
import { Thermostats } from './thermostats.js'

/**
 * Homebridge has just started, and Resideo has given the list of devices but no
 * answer yet for the device itself. That can take up to 30 seconds.
 */

const NO_RESPONSE = -70402

const location = { locationID: 1 } as any

const thermostat = {
  deviceID: 'LCC-1',
  deviceClass: 'Thermostat',
  deviceType: 'Test',
  deviceModel: 'T9-T10',
  units: 'Celsius',
  indoorTemperature: 68,
  allowedModes: ['Heat', 'Off', 'Cool', 'Auto'],
  minHeatSetpoint: 5,
  maxHeatSetpoint: 35,
  changeableValues: { mode: 'Heat', heatSetpoint: 18, coolSetpoint: 26 },
  operationStatus: { mode: 'Heat' },
  settings: {
    fan: {
      changeableValues: { mode: 'Auto' },
    },
  },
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
  accessoryValue: {
    indoorTemperature: 77,
    indoorHumidity: 61,
    batteryStatus: 'Ok',
    occupancyDet: true,
  },
} as any

type Build = (platform: ResideoPlatform, accessory: any) => deviceBase

const builders = {
  thermostat: (own: object = {}): Build => (platform, accessory) => new Thermostats(platform, accessory, location, {
    ...structuredClone(thermostat),
    ...own,
  } as any),
  roomThermostat: (own: object = {}, room: object = {}): Build => (platform, accessory) => new RoomSensorThermostat(platform, accessory, location, {
    ...structuredClone(thermostat),
    ...own,
  } as any, {
    ...structuredClone(sensor),
    ...room,
  }, { id: 0 }),
  roomSensor: (own: object = {}): Build => (platform, accessory) => new RoomSensors(platform, accessory, location, structuredClone(thermostat) as any, {
    ...structuredClone(sensor),
    ...own,
  }, { id: 0 }),
  leakDetector: (own: object = {}): Build => (platform, accessory) => new LeakSensor(platform, accessory, location, {
    deviceID: 'leak-1',
    deviceClass: 'LeakDetector',
    deviceType: 'Test',
    waterPresent: false,
    ...own,
  } as any),
}

let device: deviceBase

async function start(build: Build) {
  const api = new HomebridgeAPI()
  const silence = () => new Promise<never>(() => {})
  const get = vi.fn<() => Promise<unknown>>(silence)
  const post = vi.fn<(url: string, payload: unknown) => Promise<unknown>>(async () => ({ data: {} }))
  const accessory = new api.platformAccessory('Test', api.hap.uuid.generate('test'))
  accessory.context.model = 'Test'
  accessory.context.deviceID = 'LCC-1'
  device = build({
    api,
    config: { options: {} },
    platformLogging: 'none',
    version: '1.0.0',
    log: {},
    httpClient: { get, post },
    getCurrentSensorData: silence,
    refreshAccessToken: vi.fn(),
  } as unknown as ResideoPlatform, accessory)
  await vi.advanceTimersByTimeAsync(0)
  const find = (service: string, name: string) => accessory
    .getService((api.hap.Service as any)[service])!
    .getCharacteristic((api.hap.Characteristic as any)[name])
  return {
    get,
    post,
    read: (service: string, name: string) => find(service, name).handleGetRequest().catch((error: number) => error),
    write: async (service: string, name: string, value: number) => {
      const answer = find(service, name).handleSetRequest(value)
      await vi.advanceTimersByTimeAsync(1000)
      await answer
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  device.shutdown()
  vi.useRealTimers()
})

describe.each([
  ['thermostat', builders.thermostat],
  ['room sensor thermostat', builders.roomThermostat],
])('a %s which has just started', (_, build) => {
  it('shows that it heats, and not off', async () => {
    const { read } = await start(build())

    expect(await read('Thermostat', 'TargetHeatingCoolingState')).toBe(1)
    expect(await read('Thermostat', 'CurrentHeatingCoolingState')).toBe(1)
    expect(await read('Thermostat', 'TargetTemperature')).toBe(18)
    expect(await read('Thermostat', 'CoolingThresholdTemperature')).toBe(26)
  })

  it('stays off when only the temperature is changed', async () => {
    const { get, post, write } = await start(build({
      changeableValues: { mode: 'Off', heatSetpoint: 18, coolSetpoint: 26 },
    }))
    // Only the mode, so the temperatures below are from the list
    get.mockResolvedValue({
      data: {
        changeableValues: { mode: 'Off' },
      },
    })

    await write('Thermostat', 'HeatingThresholdTemperature', 19)

    expect(post.mock.calls.map(([, payload]) => payload)).toEqual([
      expect.objectContaining({ mode: 'Off', heatSetpoint: 19, coolSetpoint: 26 }),
    ])
  })

  it('says no response for what the list does not have', async () => {
    const { read } = await start(build({ operationStatus: undefined }))

    expect(await read('Thermostat', 'CurrentHeatingCoolingState')).toBe(NO_RESPONSE)
  })
})

describe('the fan of a thermostat which has just started', () => {
  it('shows what it does', async () => {
    const { read } = await start(builders.thermostat())

    expect(await read('Fanv2', 'Active')).toBe(0)
    expect(await read('Fanv2', 'TargetFanState')).toBe(1)
  })
})

describe('a room sensor which has just started', () => {
  it('shows its own values', async () => {
    const { read } = await start(builders.roomSensor())

    expect(await read('OccupancySensor', 'OccupancyDetected')).toBe(1)
    expect(await read('TemperatureSensor', 'CurrentTemperature')).toBeCloseTo(25, 0)
    expect(await read('HumiditySensor', 'CurrentRelativeHumidity')).toBe(61)
  })
})

describe('readings which Resideo does not give', () => {
  it('are no response for a room sensor', async () => {
    const { read } = await start(builders.roomSensor({ accessoryValue: undefined }))

    expect(await read('OccupancySensor', 'OccupancyDetected')).toBe(NO_RESPONSE)
    expect(await read('TemperatureSensor', 'CurrentTemperature')).toBe(NO_RESPONSE)
    expect(await read('HumiditySensor', 'CurrentRelativeHumidity')).toBe(NO_RESPONSE)
  })

  it('are no response for a room sensor with only some of them', async () => {
    const { read } = await start(builders.roomSensor({
      accessoryValue: { batteryStatus: 'Ok', occupancyDet: true },
    }))

    expect(await read('OccupancySensor', 'OccupancyDetected')).toBe(1)
    expect(await read('TemperatureSensor', 'CurrentTemperature')).toBe(NO_RESPONSE)
    expect(await read('HumiditySensor', 'CurrentRelativeHumidity')).toBe(NO_RESPONSE)
  })

  it('are no response for the thermostat of a room, which can still be controlled', async () => {
    const { read } = await start(builders.roomThermostat({ indoorHumidity: 45 }, { accessoryValue: undefined }))

    expect(await read('Thermostat', 'CurrentTemperature')).toBe(NO_RESPONSE)
    expect(await read('HumiditySensor', 'CurrentRelativeHumidity')).toBe(NO_RESPONSE)
    expect(await read('Thermostat', 'TargetHeatingCoolingState')).toBe(1)
    expect(await read('Thermostat', 'TargetTemperature')).toBe(18)
  })

  it('are no response for a leak detector', async () => {
    const { read } = await start(builders.leakDetector({ indoorHumidity: 48 }))

    expect(await read('TemperatureSensor', 'CurrentTemperature')).toBe(NO_RESPONSE)
    expect(await read('HumiditySensor', 'CurrentRelativeHumidity')).toBe(48)
  })
})
