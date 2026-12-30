/* eslint-disable antfu/no-import-dist, antfu/no-import-node-modules-by-path --
 * Homebridge's package has no other way to its own API class, which gives these
 * tests real HomeKit accessories */
import type { ResideoPlatform } from '../Platform.HAP.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HomebridgeAPI } from '../../node_modules/homebridge/dist/api.js'
import { RoomSensorThermostat } from './roomsensorthermostats.js'
import { Thermostats } from './thermostats.js'

const OFF = 0
const HEAT = 1
const COOL = 2
const AUTO = 3
const NO_RESPONSE = -70402

const heating = {
  deviceID: 'LCC-1',
  deviceClass: 'Thermostat',
  deviceType: 'Test',
  deviceModel: 'T9-T10',
  units: 'Celsius',
  indoorTemperature: 68,
  allowedModes: ['Heat', 'Off', 'Cool', 'Auto'],
  minHeatSetpoint: 5,
  maxHeatSetpoint: 35,
  changeableValues: { mode: 'Heat', heatSetpoint: 20, coolSetpoint: 25 },
  operationStatus: { mode: 'Heat' },
  // Only the first status request, unless a test asks for another
  refreshRate: 86400,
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
  accessoryValue: { indoorTemperature: 68, indoorHumidity: 50 },
} as any

const location = { locationID: 1 } as any

const builders: Record<string, (platform: ResideoPlatform, accessory: any, device: any) => Thermostats | RoomSensorThermostat> = {
  'thermostat': (platform, accessory, device) => new Thermostats(platform, accessory, location, device),
  'room sensor thermostat': (platform, accessory, device) => new RoomSensorThermostat(platform, accessory, location, device, sensor, { id: 0 }),
}

let device: Thermostats | RoomSensorThermostat
const devices: typeof device[] = []

/** A thermostat in HomeKit which is heating, and the requests it makes to Resideo */
async function start(name: string, own: object = {}, options: object = {}) {
  const api = new HomebridgeAPI()
  /** What Resideo has */
  const status = {
    ...structuredClone(heating),
    ...structuredClone(own),
  } as any
  const get = vi.fn(async (url: string) => ({
    data: structuredClone(url.endsWith('/fan')
      ? status.settings.fan
      : status),
  }))
  const post = vi.fn<(url: string, payload: any) => Promise<any>>(async () => ({ data: {} }))
  const log = {
    error: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }
  const platform = {
    api,
    config: { options },
    platformLogging: 'standard',
    version: '1.0.0',
    log,
    httpClient: { get, post },
    getCurrentSensorData: async () => ({
      [sensor.roomId]: { [sensor.accessoryId]: sensor },
    }),
    refreshAccessToken: vi.fn(),
  } as unknown as ResideoPlatform
  /** The same thermostat as another accessory */
  const show = async (name: string) => {
    const accessory = new api.platformAccessory(name, api.hap.uuid.generate(name))
    accessory.context.model = 'Test'
    accessory.context.deviceID = 'LCC-1'
    device = builders[name](platform, accessory, structuredClone(status))
    devices.push(device)
    await vi.advanceTimersByTimeAsync(0)

    const { Characteristic, Service } = api.hap
    const characteristic = (which: 'mode' | 'target' | 'heat' | 'cool' | 'fan' | 'fanAuto') => accessory.getService(which.startsWith('fan')
      ? Service.Fanv2
      : Service.Thermostat)!.getCharacteristic({
      mode: Characteristic.TargetHeatingCoolingState,
      target: Characteristic.TargetTemperature,
      heat: Characteristic.HeatingThresholdTemperature,
      cool: Characteristic.CoolingThresholdTemperature,
      fan: Characteristic.Active,
      fanAuto: Characteristic.TargetFanState,
    }[which])
    return {
      limits: () => {
        const { minValue, maxValue } = characteristic('target').props
        return [minValue, maxValue]
      },
      read: async (which: Parameters<typeof characteristic>[0]) => await characteristic(which).handleGetRequest(),
      /** What HomeKit gets back for a command: nothing, or an error code */
      write: (which: Parameters<typeof characteristic>[0], value: number) =>
        characteristic(which).handleSetRequest(value).then(() => 'done', (error: number) => error),
    }
  }
  return {
    status,
    get,
    post,
    log,
    sent: () => post.mock.calls.map(([, payload]) => payload),
    show,
    ...await show(name),
  }
}

const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  devices.splice(0).forEach(started => started.shutdown())
  vi.useRealTimers()
})

describe.each(Object.keys(builders))('a %s in HomeKit', (name) => {
  it.each([
    ['Celsius', 5, 35, 5, 35],
    ['Fahrenheit', 50, 90, 10, 32],
  ])('has the right limits for %s when it is new', async (units, minHeatSetpoint, maxHeatSetpoint, min, max) => {
    const { limits } = await start(name, { units, minHeatSetpoint, maxHeatSetpoint })

    expect(limits()).toEqual([min, max])
  })

  it.each([
    [
      'target',
      22,
      { mode: 'Off' },
    ],
    [
      'heat',
      22,
      { mode: 'Off', heatSetpoint: 22 },
    ],
    [
      'cool',
      27,
      { mode: 'Off', coolSetpoint: 27 },
    ],
  ] as const)('stays off when somebody turned it off on the wall before a change of the %s temperature', async (which, value, payload) => {
    const { read, sent, status, write } = await start(name)
    status.changeableValues.mode = 'Off'

    const answer = write(which, value)
    await seconds(1)

    expect(await answer).toBe('done')
    expect(sent()).toEqual([
      expect.objectContaining(payload),
    ])
    expect(await read('mode')).toBe(OFF)
  })

  it.each([
    [
      'cannot be reached',
      () => Promise.reject(new Error('connect ECONNREFUSED')),
    ],
    [
      'does not give the mode',
      async () => ({ data: {} }),
    ],
  ])('sends no temperature, and says so, when Resideo %s', async (_, answers) => {
    const { get, post, read, write } = await start(name)
    get.mockImplementation(answers as any)

    const answer = write('target', 22)
    await seconds(1)

    expect(await answer).toBe(NO_RESPONSE)
    expect(post).not.toHaveBeenCalled()
    expect(await read('target')).toBe(20)
  })

  it('asks for the mode once for temperatures which change together, and not for a mode', async () => {
    const { get, sent, write } = await start(name)
    get.mockClear()

    void write('heat', 19)
    void write('cool', 26)
    await seconds(1)
    expect(get).toHaveBeenCalledTimes(1)
    expect(sent()).toHaveLength(1)

    await seconds(60)
    get.mockClear()
    void write('mode', OFF)
    await seconds(1)
    expect(get).not.toHaveBeenCalled()
    expect(sent()).toHaveLength(2)
  })

  it('stays off when the temperature changes while Resideo still gives the mode from before', async () => {
    const { sent, write } = await start(name)

    void write('mode', OFF)
    await seconds(1)
    // The status still says heat
    void write('target', 22)
    await seconds(1)

    expect(sent().map(({ mode }) => mode)).toEqual(['Off', 'Off'])
  })

  it('turns on in a scene with the mode it seems to have, when somebody turned it off on the wall', async () => {
    const { sent, status, write } = await start(name)
    status.changeableValues.mode = 'Off'

    void write('mode', HEAT)
    void write('target', 22)
    await seconds(1)

    expect(sent()).toEqual([
      expect.objectContaining({ mode: 'Heat', heatSetpoint: 22 }),
    ])
  })

  it('sends nothing for the mode it has, also with a later temperature', async () => {
    const { sent, status, write } = await start(name)

    expect(await write('mode', HEAT)).toBe('done')
    await seconds(60)
    expect(sent()).toEqual([])

    status.changeableValues.mode = 'Off'
    void write('target', 22)
    await seconds(1)
    expect(sent().map(({ mode }) => mode)).toEqual(['Off'])
  })

  it('turns off', async () => {
    const { read, sent, write } = await start(name)

    const answer = write('mode', OFF)
    await seconds(1)

    expect(await answer).toBe('done')
    expect(sent()).toEqual([
      expect.objectContaining({ mode: 'Off', heatSetpoint: 20, coolSetpoint: 25 }),
    ])
    expect(await read('mode')).toBe(OFF)
  })

  it('says so when it could not be turned off, and does not show off', async () => {
    const { log, post, read, write } = await start(name)
    post.mockRejectedValue(new Error('connect ECONNREFUSED'))

    const answer = write('mode', OFF)
    await seconds(1)

    expect(await answer).toBe(NO_RESPONSE)
    expect(await read('mode')).toBe(HEAT)
    expect(log.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('ECONNREFUSED'))
  })

  it('does not show off before Resideo has the change', async () => {
    const { post, read, write } = await start(name)
    post.mockImplementation(() => new Promise(() => {}))

    void write('mode', OFF)
    await seconds(1)

    expect(await read('mode')).toBe(HEAT)
  })

  it.each([
    ['target', 'Heat', 21, 20],
    ['heat', 'Auto', 21, 20],
    ['cool', 'Auto', 27, 25],
  ] as const)('says so when the %s temperature could not be changed, and shows the old one', async (which, mode, value, old) => {
    const { post, read, write } = await start(name, {
      changeableValues: { ...heating.changeableValues, mode },
    })
    post.mockRejectedValue(new Error('connect ECONNREFUSED'))

    const answer = write(which, value)
    await seconds(1)

    expect(await answer).toBe(NO_RESPONSE)
    expect(await read(which)).toBe(old)
  })

  it.each([
    [
      'fahrenheit',
      'Celsius',
      { minHeatSetpoint: 50, maxHeatSetpoint: 90 },
      { heatSetpoint: 68, coolSetpoint: 77 },
      { heatSetpoint: 72, coolSetpoint: 77 },
    ],
    [
      'celsius',
      'Fahrenheit',
      { minHeatSetpoint: 5, maxHeatSetpoint: 35 },
      { heatSetpoint: 20, coolSetpoint: 25 },
      { heatSetpoint: 22, coolSetpoint: 25 },
    ],
  ])('reads and sends %s when the settings force it on a thermostat that says %s', async (convertUnits, units, limits, setpoints, payload) => {
    const { read, sent, write } = await start(name, {
      units,
      ...limits,
      changeableValues: {
        ...heating.changeableValues,
        ...setpoints,
      },
    }, { convertUnits })
    expect(await read('target')).toBe(20)

    void write('target', 22)
    await seconds(1)

    expect(sent()).toEqual([
      expect.objectContaining(payload),
    ])
  })

  it('sends the mode and the temperature of a scene together, in either order', async () => {
    const { read, sent, write } = await start(name)

    const cooling = [
      write('mode', COOL),
      write('target', 23),
    ]
    await seconds(1)
    const again = [
      write('target', 22),
      write('mode', HEAT),
    ]
    await seconds(1)

    expect(await Promise.all([
      ...cooling,
      ...again,
    ])).toEqual(['done', 'done', 'done', 'done'])
    expect(sent()).toEqual([
      expect.objectContaining({ mode: 'Cool', heatSetpoint: 20, coolSetpoint: 23 }),
      expect.objectContaining({ mode: 'Heat', heatSetpoint: 22, coolSetpoint: 23 }),
    ])
    expect(await read('target')).toBe(22)
  })

  it('sends the temperatures for heating and cooling in auto', async () => {
    const { read, sent, write } = await start(name)

    void write('mode', AUTO)
    void write('heat', 19)
    void write('cool', 26)
    await seconds(1)

    expect(sent()).toEqual([
      expect.objectContaining({ mode: 'Auto', heatSetpoint: 19, coolSetpoint: 26 }),
    ])
    expect(await read('heat')).toBe(19)
    expect(await read('cool')).toBe(26)
  })

  // The next status only comes after a while, and says what Resideo has by then
  it('turns off again right after it was turned on', async () => {
    const { read, sent, write } = await start(name, {
      changeableValues: { ...heating.changeableValues, mode: 'Off' },
    })

    void write('mode', HEAT)
    await seconds(1)
    void write('mode', OFF)
    await seconds(1)

    expect(sent().map(({ mode }) => mode)).toEqual(['Heat', 'Off'])
    expect(await read('mode')).toBe(OFF)
  })

  it('turns off when somebody turned it on since the last status', async () => {
    const { sent, status, write } = await start(name, {
      changeableValues: { ...heating.changeableValues, mode: 'Off' },
    })
    status.changeableValues.mode = 'Heat'

    const answer = write('mode', OFF)
    await seconds(1)

    expect(await answer).toBe('done')
    expect(sent().map(({ mode }) => mode)).toEqual(['Off'])
  })

  it('does not send another mode which it already has, as that ends the schedule', async () => {
    const { sent, write } = await start(name)

    const answer = write('mode', HEAT)
    await seconds(1)

    expect(await answer).toBe('done')
    expect(sent()).toEqual([])
  })

  it.each([
    [
      'emergency heat as heat',
      { mode: 'EmergencyHeat' },
      'Heat',
      HEAT,
    ],
    [
      'a mode it does not know as heat while it heats',
      { mode: 'Other' },
      'Heat',
      HEAT,
    ],
    [
      'a mode it does not know as cool while it cools',
      { mode: 'Other' },
      'Cool',
      COOL,
    ],
    [
      'auto as heat when it has no auto mode',
      { mode: 'Auto' },
      'EquipmentOff',
      HEAT,
    ],
    [
      'auto as cool when it has no auto mode and cools',
      { mode: 'Auto', heatCoolMode: 'Cool' },
      'EquipmentOff',
      COOL,
    ],
    [
      'no response for a mode it does not know while it does nothing',
      { mode: 'Other' },
      'EquipmentOff',
      NO_RESPONSE,
    ],
  ])('shows %s, and not the off from before', async (_, values, operation, shown) => {
    const { read, status } = await start(name, {
      allowedModes: ['Heat', 'Off', 'Cool', 'EmergencyHeat'],
      changeableValues: { ...heating.changeableValues, mode: 'Off' },
    })
    expect(await read('mode')).toBe(OFF)

    Object.assign(status.changeableValues, values)
    status.operationStatus.mode = operation
    await device.refreshStatus()

    expect(await read('mode').catch(error => error)).toBe(shown)
  })

  it.each([
    [
      'no response for emergency heat when it has no heat',
      'EmergencyHeat',
      ['EmergencyHeat', 'Off', 'Cool'],
      NO_RESPONSE,
    ],
    [
      'no response for heat when it does not list it',
      'Heat',
      ['Off', 'Cool'],
      NO_RESPONSE,
    ],
    [
      'auto as cool when it can only cool',
      'Auto',
      ['Off', 'Cool'],
      COOL,
    ],
  ])('shows %s, and not the last mode', async (_, mode, allowedModes, shown) => {
    const { read, status } = await start(name, {
      allowedModes,
      changeableValues: { ...heating.changeableValues, mode: 'Off' },
    })
    expect(await read('mode')).toBe(OFF)

    status.changeableValues.mode = mode
    await device.refreshStatus()

    expect(await read('mode').catch(error => error)).toBe(shown)
  })

  it('stays in emergency heat when only the temperature changes', async () => {
    const { sent, write } = await start(name, {
      changeableValues: { ...heating.changeableValues, mode: 'EmergencyHeat' },
    })

    void write('target', 22)
    await seconds(1)

    expect(sent()).toEqual([
      expect.objectContaining({ mode: 'EmergencyHeat', heatSetpoint: 22 }),
    ])
  })

  it('shows heat for a thermostat which does not say what modes it has', async () => {
    const { read } = await start(name, { allowedModes: undefined })

    expect(await read('mode')).toBe(HEAT)
  })

  it('stays on when it is turned off and on again at once', async () => {
    const { read, sent, write } = await start(name)

    void write('mode', OFF)
    void write('mode', HEAT)
    await seconds(1)

    expect(sent().map(({ mode }) => mode)).toEqual(['Heat'])
    expect(await read('mode')).toBe(HEAT)
  })

  it('does not go back to a status from before the change', async () => {
    const { get, read, status, write } = await start(name, {
      changeableValues: { ...heating.changeableValues, mode: 'Off' },
    })
    const old = structuredClone(status)
    get.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 2000))
      return { data: old }
    })

    void device.refreshStatus()
    void write('mode', HEAT)
    await seconds(3)

    expect(await read('mode')).toBe(HEAT)
  })

  it('does not wait for the retries of an older change before it turns off', async () => {
    const { post, sent, write } = await start(name, { retry: true, maxRetries: 3, delayBetweenRetries: 60 })
    post.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))

    const warmer = write('target', 25)
    await seconds(1)
    const off = write('mode', OFF)
    await seconds(1)

    expect(await warmer).toBe(NO_RESPONSE)
    expect(await off).toBe('done')
    expect(sent().map(({ mode, heatSetpoint }) => [mode, heatSetpoint])).toEqual([
      ['Heat', 25],
      ['Off', 20],
    ])
  })

  // HomeKit does not wait longer than 9 seconds, and then says that it failed
  it('answers HomeKit in time with a long push rate', async () => {
    const { write } = await start(name, { pushRate: 30 })
    const answered = vi.fn()

    void write('mode', OFF).then(answered)
    await seconds(8)

    expect(answered).toHaveBeenCalledWith('done')
  })

  it('answers a command which still waits when Homebridge shuts down', async () => {
    const { post, write } = await start(name)

    const answer = write('mode', OFF)
    device.shutdown()
    await seconds(1)

    expect(await answer).toBe(NO_RESPONSE)
    expect(post).not.toHaveBeenCalled()
  })
})

describe('a thermostat of a model which only takes a target temperature', () => {
  const model = { deviceModel: 'Unknown' }

  it('refuses to turn off, and does not show off', async () => {
    const { post, read, write } = await start('thermostat', model)

    const answer = write('mode', OFF)
    await seconds(1)

    expect(await answer).toBe(NO_RESPONSE)
    expect(await read('mode')).toBe(HEAT)
    expect(post).not.toHaveBeenCalled()
  })

  it.each(['heat', 'cool'] as const)('refuses another %s temperature', async (which) => {
    const { post, read, write } = await start('thermostat', model)
    const old = await read(which)

    const answer = write(which, 24)
    await seconds(1)

    expect(await answer).toBe(NO_RESPONSE)
    expect(await read(which)).toBe(old)
    expect(post).not.toHaveBeenCalled()
  })

  it('takes the target temperature, also with the mode it already has', async () => {
    const { read, sent, write } = await start('thermostat', model)

    const answers = [
      write('mode', HEAT),
      write('target', 22),
    ]
    await seconds(1)

    expect(await Promise.all(answers)).toEqual(['done', 'done'])
    expect(sent()).toEqual([
      expect.objectContaining({ thermostatSetpoint: 22, unit: 'Celsius' }),
    ])
    expect(await read('target')).toBe(22)
  })
})

describe('the fan of a thermostat in HomeKit', () => {
  const MANUAL = 0
  const ON = 1
  const withFan = (mode: string) => ({
    settings: {
      fan: {
        changeableValues: { mode },
      },
    },
  })

  it('turns off', async () => {
    const { read, sent, write } = await start('thermostat', withFan('On'))

    const answer = write('fan', OFF)
    await seconds(1)

    expect(await answer).toBe('done')
    expect(sent()).toEqual([
      { mode: 'Circulate' },
    ])
    expect(await read('fan')).toBe(OFF)
  })

  it.each([
    ['fan', OFF, ON],
    ['fanAuto', 1, MANUAL],
  ] as const)('says so when a change of %s failed, and shows the old state', async (which, value, old) => {
    const { post, read, write } = await start('thermostat', withFan('On'))
    post.mockRejectedValue(new Error('connect ECONNREFUSED'))

    const answer = write(which, value)
    await seconds(1)

    expect(await answer).toBe(NO_RESPONSE)
    expect(await read(which)).toBe(old)
  })
})

describe('a thermostat and one of its rooms in HomeKit', () => {
  it.each([
    ['thermostat', 'room sensor thermostat'],
    ['room sensor thermostat', 'thermostat'],
  ])('stay off when the %s is turned off and the temperature of the %s changes', async (first, second) => {
    const { post, sent, show, write } = await start(first)
    const other = await show(second)
    // Resideo needs longer for this one, and still says heat after it
    post.mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 2000, { data: {} })))

    void write('mode', OFF)
    void other.write('target', 22)
    await seconds(5)

    expect(sent().map(({ mode }) => mode)).toEqual(['Off', 'Off'])
    expect(await other.read('mode')).toBe(OFF)
  })

  it('ask for the mode once for temperatures of the same scene', async () => {
    const { get, sent, show, write } = await start('thermostat')
    const other = await show('room sensor thermostat')
    get.mockClear()

    void write('target', 22)
    void other.write('target', 22)
    await seconds(1)

    expect(get).toHaveBeenCalledTimes(1)
    expect(sent()).toHaveLength(2)
  })
})
