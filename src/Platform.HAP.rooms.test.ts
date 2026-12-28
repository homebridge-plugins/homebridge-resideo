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
const BEDROOM_THERMOSTAT = 'IndoorAirSensor-S1-RoomSensorThermostat'
// Older versions used the number of the sensor, which two thermostats can share
const OLD_BEDROOM_THERMOSTAT = 'IndoorAirSensor-1-RoomSensorThermostat'
const KITCHEN = 'IndoorAirSensor-S2-RoomSensor'
const KITCHEN_THERMOSTAT = 'IndoorAirSensor-S2-RoomSensorThermostat'

let stop: () => void

afterEach(() => {
  stop()
  vi.clearAllMocks()
})

const oneT9 = {
  'LCC-9': [
    room(5, 1, 'Bedroom', 'S1'),
    room(6, 2, 'Kitchen', 'S2'),
  ],
}

/**
 * Start with a T9 and a sensor in two rooms, and give what HomeKit then has.
 * The owners are the serial numbers Homebridge has stored with the accessories.
 */
async function start(devices: Record<string, unknown>[], cached: string[] = [], rooms: Record<string, unknown[]> = oneT9, owners: Record<string, string> = {}) {
  const shown = new Set(cached)
  const listeners: Record<string, () => Promise<void> | void> = {}
  const api = {
    hap: {
      uuid: {
        generate: (id: string) => id,
      },
      Service: { AccessoryInformation: {} },
      Characteristic: { ConfiguredName: {}, Name: {} },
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
    publishExternalAccessories: (_plugin: string, [{ UUID }]: PlatformAccessory[]) => shown.add(UUID),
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
          rooms: structuredClone(rooms[url.split('/').at(-4)!]),
        }
      : [
          {
            locationID: 1,
            name: 'Home',
            devices: Object.keys(rooms).map(deviceID => ({
              ...structuredClone(t9),
              deviceID,
            })),
          },
        ],
  }) as any)
  for (const id of cached) {
    platform.configureAccessory({
      UUID: id,
      displayName: id,
      context: { deviceID: owners[id] },
      services: [],
    } as unknown as PlatformAccessory)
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
    expect(await start([], [OLD_BEDROOM_THERMOSTAT], oneT9, { [OLD_BEDROOM_THERMOSTAT]: 'S1' })).toEqual([BEDROOM, KITCHEN, LOUNGE])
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
    ])).toEqual([KITCHEN, KITCHEN_THERMOSTAT, LOUNGE])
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

describe('the ID of a room thermostat', () => {
  // Both thermostats number their first sensor 1
  const twoT9s = {
    'LCC-8': [
      room(5, 1, 'Bedroom', 'S1'),
    ],
    'LCC-9': [
      room(5, 1, 'Kitchen', 'S2'),
    ],
  }
  const asThermostats = ['LCC-8', 'LCC-9'].map(deviceID => ({
    deviceID,
    thermostat: {
      roompriority: { deviceType: 'Thermostat' },
    },
  }))
  const thermostatsIn = (shown: string[]) => shown.filter(id => id.endsWith('RoomSensorThermostat'))

  it('is not shared by the sensors of two thermostats', async () => {
    expect(thermostatsIn(await start(asThermostats, [], twoT9s))).toEqual([BEDROOM_THERMOSTAT, KITCHEN_THERMOSTAT])
  })

  it('stays the same for a room which is in HomeKit already, so it keeps its setup', async () => {
    const owners = { [OLD_BEDROOM_THERMOSTAT]: 'S1' }
    expect(thermostatsIn(await start(asThermostats, [OLD_BEDROOM_THERMOSTAT], oneT9, owners))).toEqual([OLD_BEDROOM_THERMOSTAT, KITCHEN_THERMOSTAT])
  })

  it('stays with the sensor which had it last, and the other one gets its own', async () => {
    const owners = { [OLD_BEDROOM_THERMOSTAT]: 'S2' }
    expect(thermostatsIn(await start(asThermostats, [OLD_BEDROOM_THERMOSTAT], twoT9s, owners))).toEqual([OLD_BEDROOM_THERMOSTAT, BEDROOM_THERMOSTAT])
  })

  it('stays the same when an old version did not store which sensor has it', async () => {
    expect(thermostatsIn(await start(asThermostats, [OLD_BEDROOM_THERMOSTAT]))).toEqual([OLD_BEDROOM_THERMOSTAT, KITCHEN_THERMOSTAT])
  })

  it('stays the same for external accessories, which Homebridge does not store', async () => {
    const external = asThermostats.map(device => ({ ...device, external: true }))
    expect(thermostatsIn(await start(external))).toEqual([OLD_BEDROOM_THERMOSTAT, 'IndoorAirSensor-2-RoomSensorThermostat'])
    stop()
    expect(thermostatsIn(await start(external, [], twoT9s))).toEqual([OLD_BEDROOM_THERMOSTAT, KITCHEN_THERMOSTAT])
  })
})
