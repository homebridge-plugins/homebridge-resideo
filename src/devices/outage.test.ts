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
import { Valve } from './valve.js'

const NO_RESPONSE = -70402
const POLL_SECONDS = 120

const location = { locationID: 1 } as any

const leak = {
  deviceID: 'device-1',
  deviceClass: 'LeakDetector',
  deviceType: 'Test',
  waterPresent: false,
  hasDeviceCheckedIn: true,
  batteryRemaining: 80,
  indoorHumidity: 48,
  currentSensorReadings: { temperature: 21.5, humidity: 48 },
}

const valve = {
  deviceID: 'device-1',
  deviceClass: 'ShutoffValve',
  deviceType: 'Test',
  actuatorValve: { valveStatus: 'Open' },
}

const thermostat = {
  deviceID: 'device-1',
  deviceClass: 'Thermostat',
  deviceType: 'Test',
  deviceModel: 'T9-T10',
  units: 'Celsius',
  indoorTemperature: 20,
  indoorHumidity: 45,
  allowedModes: ['Heat', 'Off', 'Cool', 'Auto'],
  minHeatSetpoint: 5,
  maxHeatSetpoint: 30,
  changeableValues: { mode: 'Heat', heatSetpoint: 20, coolSetpoint: 25 },
  operationStatus: { mode: 'Heat' },
  settings: { fan: {} },
}

const sensor = {
  accessoryId: 0,
  roomId: 0,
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
    occupancyDet: false,
  },
} as any

const group = { id: 0 } as any

const builders: Record<string, { status: object, build: (platform: ResideoPlatform, accessory: any, own: object) => deviceBase }> = {
  'leak sensor': {
    status: leak,
    build: (platform, accessory, own) => new LeakSensor(platform, accessory, location, {
      ...leak,
      ...own,
    } as any),
  },
  'valve': {
    status: valve,
    build: (platform, accessory, own) => new Valve(platform, accessory, location, {
      ...valve,
      ...own,
    } as any),
  },
  'thermostat': {
    status: thermostat,
    build: (platform, accessory, own) => new Thermostats(platform, accessory, location, {
      ...thermostat,
      ...own,
    } as any),
  },
  'room sensor': {
    status: thermostat,
    build: (platform, accessory, own) => new RoomSensors(platform, accessory, location, {
      ...thermostat,
      ...own,
    } as any, sensor, group),
  },
  'room sensor thermostat': {
    status: thermostat,
    build: (platform, accessory, own) => new RoomSensorThermostat(platform, accessory, location, {
      ...thermostat,
      ...own,
    } as any, sensor, group),
  },
}

let device: deviceBase | undefined

/** A device in HomeKit, with Resideo within reach or not */
async function start(name: string, reachable: boolean, own: object = {}) {
  const api = new HomebridgeAPI()
  const internet = {
    reachable,
    rooms: true,
    /** What Resideo says about the room */
    list: [
      [sensor],
    ] as unknown,
  }
  const { status, build } = builders[name]
  const answer = async (data: unknown, works = true) => {
    if (!internet.reachable || !works) {
      throw new Error('connect ECONNREFUSED')
    }
    return structuredClone(data)
  }
  const platform = {
    api,
    config: { options: {} },
    platformLogging: 'none',
    version: '1.0.0',
    log: {},
    httpClient: {
      get: async (url: string) => ({
        data: await answer(url.endsWith('/fan')
          ? {
              changeableValues: { mode: 'Auto' },
            }
          : status),
      }),
    },
    getCurrentSensorData: () => answer(internet.list, internet.rooms),
    refreshAccessToken: vi.fn(),
  } as unknown as ResideoPlatform
  const accessory = new api.platformAccessory(name, api.hap.uuid.generate(name))
  accessory.context.model = 'Test'
  accessory.context.deviceID = 'device-1'
  device = build(platform, accessory, { refreshRate: POLL_SECONDS, ...own })
  await vi.advanceTimersByTimeAsync(10)

  const { AccessoryInformation } = api.hap.Service
  const { ChargingState, ConfiguredName, Name, ValveType } = api.hap.Characteristic
  const fixed = [
    ChargingState,
    ConfiguredName,
    Name,
    ValveType,
  ].map(({ UUID }) => UUID)
  return {
    internet,
    poll: (count = 1) => vi.advanceTimersByTimeAsync(count * POLL_SECONDS * 1000),
    /** How many of the values from Resideo can be read, and how many say "No Response" */
    async values() {
      const answers = await Promise.all(accessory.services
        .filter(({ UUID }) => UUID !== AccessoryInformation.UUID)
        .flatMap(({ characteristics }) => characteristics)
        .filter(({ UUID }) => !fixed.includes(UUID))
        .map(characteristic => characteristic.handleGetRequest().then(() => 'value', error => error)))
      return {
        shown: answers.filter(answer => answer === 'value').length,
        noResponse: answers.filter(answer => answer === NO_RESPONSE).length,
      }
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  device?.shutdown()
  vi.useRealTimers()
})

describe.each(Object.keys(builders))('a %s while Resideo cannot be reached', (name) => {
  it('keeps its values for two failed polls, then says no response until Resideo is back', async () => {
    const { internet, poll, values } = await start(name, true)
    const { shown, noResponse } = await values()
    expect(shown).toBeGreaterThan(0)
    expect(noResponse).toBe(0)

    internet.reachable = false
    await poll(2)
    expect(await values()).toEqual({ shown, noResponse: 0 })

    await poll()
    expect(await values()).toEqual({ shown: 0, noResponse: shown })

    internet.reachable = true
    await poll()
    expect(await values()).toEqual({ shown, noResponse: 0 })
  })

  it('does not count the retries of one poll', async () => {
    const { internet, poll, values } = await start(name, true, { retry: true, maxRetries: 5, delayBetweenRetries: 5 })

    internet.reachable = false
    await poll()
    await vi.advanceTimersByTimeAsync(60 * 1000)

    expect((await values()).noResponse).toBe(0)
  })

  it('does not show the values of the last run when the first request fails', async () => {
    const { values } = await start(name, false)

    expect((await values()).shown).toBe(0)
  })
})

describe('a room sensor thermostat', () => {
  it('says no response when only the status of its room stays away', async () => {
    const { internet, poll, values } = await start('room sensor thermostat', true)

    internet.rooms = false
    await poll(3)

    expect((await values()).shown).toBe(0)
  })
})

describe('a room sensor', () => {
  it.each([
    [
      'is no longer in its room',
      [[]],
    ],
    ['is no longer in the list, and its room neither', []],
    [
      'has no readings',
      [
        [
          { ...sensor, accessoryValue: undefined },
        ],
      ],
    ],
  ])('says no response when it %s, until Resideo has it again', async (_, list) => {
    const { internet, poll, values } = await start('room sensor', true)
    const { shown } = await values()
    const { list: complete } = internet

    internet.list = list
    await poll(3)
    expect(await values()).toEqual({ shown: 0, noResponse: shown })

    internet.list = complete
    await poll()
    expect(await values()).toEqual({ shown, noResponse: 0 })
  })
})
