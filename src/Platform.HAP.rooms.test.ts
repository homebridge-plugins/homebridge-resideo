import type { API, Logging, PlatformAccessory } from 'homebridge'

import type { ResideoPlatformConfig } from './settings.js'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { RoomSensors } from './devices/roomsensors.js'
import { ResideoPlatform } from './Platform.HAP.js'

// Which rooms go to HomeKit is what counts here, not what is in the accessories
vi.mock('./devices/thermostats.js', () => ({
  Thermostats: vi.fn(),
}))
vi.mock('./devices/roomsensors.js', () => ({
  RoomSensors: vi.fn(),
}))
vi.mock('./devices/roomsensorthermostats.js', () => ({
  RoomSensorThermostat: vi.fn(),
}))

const t9 = {
  deviceID: 'LCC-9',
  deviceClass: 'Thermostat',
  deviceModel: 'T9-T10',
  userDefinedDeviceName: 'Lounge',
  groups: [
    { id: 0 },
  ],
}

function room(id: number, accessoryId: number, name: string, serialNumber: string) {
  return {
    id,
    accessories: [
      {
        accessoryId,
        accessoryAttribute: {
          type: 'IndoorAirSensor',
          name,
          model: '4352',
          serialNumber,
          softwareRevision: '1.0',
        },
        accessoryValue: {},
      },
    ],
  }
}

const LOUNGE = 'LCC-9-Thermostat'
const BEDROOM = 'IndoorAirSensor-S1-RoomSensor'
const BEDROOM_THERMOSTAT = 'IndoorAirSensor-1-RoomSensorThermostat'
const KITCHEN = 'IndoorAirSensor-S2-RoomSensor'
const KITCHEN_THERMOSTAT = 'IndoorAirSensor-2-RoomSensorThermostat'

let stop: () => void

afterEach(() => {
  stop()
  vi.clearAllMocks()
})

/** Start with a T9 and a sensor in two rooms, and give what HomeKit then has */
async function start(devices: Record<string, unknown>[], cached: string[] = []) {
  const shown = new Set(cached)
  const listeners: Record<string, () => Promise<void> | void> = {}
  const api = {
    hap: {
      uuid: {
        generate: (id: string) => id,
      },
    },
    platformAccessory: class {
      context = {}
      constructor(public displayName: string, public UUID: string) {}
    },
    on: (event: string, listener: () => Promise<void>) => {
      listeners[event] = listener
    },
    updatePlatformAccessories: vi.fn(),
    registerPlatformAccessories: (_plugin: string, _platform: string, [{ UUID }]: PlatformAccessory[]) => shown.add(UUID),
    unregisterPlatformAccessories: (_plugin: string, _platform: string, [{ UUID }]: PlatformAccessory[]) => shown.delete(UUID),
  } as unknown as API
  const log = {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }
  const platform = new ResideoPlatform(log as unknown as Logging, {
    platform: 'Resideo',
    credentials: { consumerKey: 'key', consumerSecret: 'secret', refreshToken: 'refresh' },
    options: { devices },
  } as unknown as ResideoPlatformConfig, api)
  stop = () => listeners.shutdown()
  vi.spyOn(platform.httpClient, 'post').mockResolvedValue({
    data: { access_token: 'access', refresh_token: 'refresh' },
  } as any)
  vi.spyOn(platform.httpClient, 'get').mockImplementation(async (url: string) => ({
    data: url.endsWith('/rooms')
      ? {
          rooms: [
            room(5, 1, 'Bedroom', 'S1'),
            room(6, 2, 'Kitchen', 'S2'),
          ],
        }
      : [
          {
            locationID: 1,
            name: 'Home',
            devices: [
              structuredClone(t9),
            ],
          },
        ],
  }) as any)
  for (const id of cached) {
    platform.configureAccessory({ UUID: id, displayName: id, context: {} } as unknown as PlatformAccessory)
  }

  await listeners.didFinishLaunching()
  // The platform does not wait for the devices
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(log.error).not.toHaveBeenCalled()
  return [...shown].sort()
}

describe('room thermostats in HomeKit', () => {
  it('are left out unless the rooms are displayed as a thermostat', async () => {
    expect(await start([])).toEqual([BEDROOM, KITCHEN, LOUNGE])
  })

  it('are removed when the rooms are no longer displayed as a thermostat', async () => {
    expect(await start([], [BEDROOM_THERMOSTAT])).toEqual([BEDROOM, KITCHEN, LOUNGE])
  })

  it('are added when the rooms are displayed as a thermostat', async () => {
    expect(await start([
      {
        deviceID: 'LCC-9',
        thermostat: {
          roompriority: { deviceType: 'Thermostat' },
        },
      },
    ])).toEqual([
      BEDROOM_THERMOSTAT,
      KITCHEN_THERMOSTAT,
      BEDROOM,
      KITCHEN,
      LOUNGE,
    ].sort())
  })
})

describe('room sensors in HomeKit', () => {
  const hidden = {
    deviceID: 'LCC-9',
    thermostat: {
      roomsensor: { hide_roomsensor: true },
    },
  }

  it('are left out when they are hidden in the settings', async () => {
    expect(await start([hidden])).toEqual([LOUNGE])
  })

  it('are removed when they are hidden after they were added', async () => {
    expect(await start([hidden], [BEDROOM, KITCHEN])).toEqual([LOUNGE])
  })

  it('can be hidden while the rooms are displayed as a thermostat', async () => {
    const { roomsensor } = hidden.thermostat
    expect(await start([
      {
        deviceID: 'LCC-9',
        thermostat: {
          roomsensor,
          roompriority: { deviceType: 'Thermostat' },
        },
      },
    ])).toEqual([BEDROOM_THERMOSTAT, KITCHEN_THERMOSTAT, LOUNGE])
  })
})

// The Devices tab saves a room sensor by its serial number
describe('a room sensor with its own entry in the config', () => {
  it('hides that room, and leaves the other rooms', async () => {
    const devices = [
      { deviceID: 'S1', hide_device: true },
    ]
    expect(await start(devices)).toEqual([KITCHEN, LOUNGE])
    stop()
    expect(await start(devices, [BEDROOM, KITCHEN])).toEqual([KITCHEN, LOUNGE])
  })

  it('hides the thermostat of that room too', async () => {
    expect(await start([
      { deviceID: 'S1', hide_device: true },
      {
        deviceID: 'LCC-9',
        thermostat: {
          roompriority: { deviceType: 'Thermostat' },
        },
      },
    ])).toEqual([KITCHEN_THERMOSTAT, KITCHEN, LOUNGE])
  })

  it('uses its settings for that room only, and still asks for the thermostat it belongs to', async () => {
    await start([
      { deviceID: 'S1', configDeviceName: 'Bedroom', refreshRate: 300 },
      { deviceID: 'LCC-9', refreshRate: 60 },
    ])

    const rooms = vi.mocked(RoomSensors).mock.calls.map(([, , , { deviceID, refreshRate }, sensor]) => [
      sensor.accessoryAttribute.name,
      deviceID,
      refreshRate,
    ])
    expect(rooms).toEqual([
      ['Bedroom', 'LCC-9', 300],
      ['Kitchen', 'LCC-9', 60],
    ])
  })
})
