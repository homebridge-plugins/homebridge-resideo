import { describe, expect, it, vi } from 'vitest'

import { RoomSensorThermostat } from './roomsensorthermostats.js'
import { Thermostats } from './thermostats.js'

/**
 * The API's copy of a thermostat carries none of the config, so a refresh used
 * to wipe settings like the fan mode mapping. Turning the fan off in manual mode
 * then sent Circulate instead of the mode the user had chosen (#949).
 */

const fromApi = {
  deviceID: 'tstat-1',
  deviceClass: 'Thermostat',
  deviceModel: 'T5-T6',
  name: 'Hoth',
  settings: {
    fan: {
      allowedModes: ['On', 'Auto', 'Circulate'],
      changeableValues: { mode: 'Circulate' },
    },
  },
  changeableValues: { mode: 'Off' },
}

const fromConfig = {
  deviceID: 'tstat-1',
  deviceClass: 'Thermostat',
  deviceModel: 'T5',
  thermostat: {
    fan_mode_mapping: { auto_mode: 'Auto', on_mode: 'On', off_mode: 'Auto' },
  },
}

const TargetFanState = { MANUAL: 0, AUTO: 1 }
const Active = { INACTIVE: 0, ACTIVE: 1 }

/** A thermostat with only what refreshStatus and pushFanChanges use. */
function thermostat() {
  const post = vi.fn().mockResolvedValue({ data: {} })
  const tstat = Object.create(Thermostats.prototype) as Thermostats & Record<string, any>
  Object.assign(tstat, {
    failedPolls: new Map(),
    accessory: { displayName: 'Hoth' },
    device: structuredClone(fromConfig),
    location: { locationID: 1 },
    hap: {
      Characteristic: { TargetFanState, Active },
    },
    platform: {
      httpClient: { post },
    },
    getDeviceStatus: vi.fn().mockResolvedValue(structuredClone(fromApi)),
    getFanStatus: vi.fn().mockResolvedValue(fromApi.settings.fan),
    getRoomPriorityStatus: vi.fn().mockResolvedValue(undefined),
    parseStatus: vi.fn(),
    updateHomeKitCharacteristics: vi.fn(),
    statusCode: vi.fn(),
    successLog: vi.fn(),
    debugLog: vi.fn(),
    resideoAPIError: vi.fn(),
    apiError: vi.fn(),
  })
  return { tstat, post }
}

describe('a thermostat refreshing its status (#949)', () => {
  it('keeps its own settings from the config', async () => {
    const { tstat } = thermostat()

    await tstat.refreshStatus()

    expect(tstat.device.thermostat).toEqual(fromConfig.thermostat)
    expect(tstat.device.changeableValues).toEqual({ mode: 'Off' })
    expect(tstat.apiError).not.toHaveBeenCalled()
  })

  it('still uses the fan mode mapping when the fan is turned off afterwards', async () => {
    const { tstat, post } = thermostat()

    await tstat.refreshStatus()
    tstat.Fan = { TargetFanState: TargetFanState.MANUAL, Active: Active.ACTIVE }
    await tstat.pushFanChanges({ Active: Active.INACTIVE })

    expect(post).toHaveBeenCalledWith(expect.stringContaining('/thermostats/tstat-1/fan'), { mode: 'Auto' }, expect.anything())
  })
})

describe('a room sensor thermostat refreshing its status (#949)', () => {
  it('keeps its own settings from the config', async () => {
    const sensor = Object.create(RoomSensorThermostat.prototype) as RoomSensorThermostat & Record<string, any>
    Object.assign(sensor, {
      failedPolls: new Map(),
      accessory: { displayName: 'Hoth Bedroom' },
      device: structuredClone(fromConfig),
      location: { locationID: 1 },
      platform: {
        httpClient: {
          get: vi.fn().mockResolvedValue({
            data: structuredClone(fromApi),
          }),
        },
      },
      parseStatus: vi.fn(),
      updateHomeKitCharacteristics: vi.fn(),
      debugLog: vi.fn(),
      resideoAPIError: vi.fn(),
      apiError: vi.fn(),
    })

    await sensor.refreshStatus()

    expect(sensor.device.thermostat).toEqual(fromConfig.thermostat)
    expect(sensor.device.changeableValues).toEqual({ mode: 'Off' })
    expect(sensor.apiError).not.toHaveBeenCalled()
  })
})

describe('a room sensor thermostat making the thermostat follow its room', () => {
  /** The bedroom, with sensor 1 in room 5, while the thermostat follows these rooms */
  function bedroom(selectedRooms: number[]) {
    const put = vi.fn().mockResolvedValue({ data: {} })
    const sensor = Object.create(RoomSensorThermostat.prototype) as RoomSensorThermostat & Record<string, any>
    Object.assign(sensor, {
      failedPolls: new Map(),
      accessory: { displayName: 'Bedroom' },
      device: {
        deviceID: 'LCC-9',
        thermostat: {
          roompriority: { deviceType: 'Thermostat', priorityType: 'PickARoom' },
        },
      },
      location: { locationID: 1 },
      platform: {
        httpClient: { put },
      },
      roomPriorityStatus: {
        currentPriority: { selectedRooms },
      },
      sensorAccessory: {
        accessoryId: 1,
        roomId: 5,
        accessoryAttribute: { type: 'IndoorAirSensor', name: 'Bedroom' },
      },
      refreshSensorStatus: vi.fn(),
      successLog: vi.fn(),
      debugLog: vi.fn(),
    })
    return { sensor, put }
  }

  it('sends the room id, not the number of the sensor in it', async () => {
    const { sensor, put } = bedroom([1])

    await sensor.pushRoomChanges()

    expect(put).toHaveBeenCalledWith(expect.stringContaining('/thermostats/LCC-9/priority'), {
      currentPriority: {
        priorityType: 'PickARoom',
        selectedRooms: [5],
      },
    }, expect.anything())
  })

  it('sends nothing when the thermostat already follows the room', async () => {
    const { sensor, put } = bedroom([5])

    await sensor.pushRoomChanges()

    expect(put).not.toHaveBeenCalled()
  })
})

describe('a room sensor thermostat refreshing its room', () => {
  const sensorIn = (roomId: number, accessoryId: number, indoorTemperature: number, indoorHumidity: number) => ({
    roomId,
    accessoryId,
    accessoryAttribute: { type: 'IndoorAirSensor' },
    accessoryValue: { indoorTemperature, indoorHumidity },
  })

  /** The bedroom at 68 degrees Fahrenheit, while Resideo now gives these sensors */
  function bedroom(sensors: ReturnType<typeof sensorIn>[]) {
    // As the platform gives them: by room, and then by the number of the sensor
    const rooms: any[] = []
    for (const sensor of sensors) {
      rooms[sensor.roomId] ??= []
      rooms[sensor.roomId][sensor.accessoryId] = sensor
    }
    const tstat = Object.create(RoomSensorThermostat.prototype) as RoomSensorThermostat & Record<string, any>
    Object.assign(tstat, {
      failedPolls: new Map(),
      accessory: { displayName: 'Bedroom' },
      device: {
        deviceID: 'LCC-9',
        deviceModel: 'T9-T10',
        groups: [
          { id: 0 },
        ],
        thermostat: {
          roompriority: { deviceType: 'Thermostat' },
        },
        changeableValues: { mode: 'Heat', heatSetpoint: 68, coolSetpoint: 76 },
        operationStatus: { mode: 'Heat' },
      },
      group: { id: 0 },
      location: { locationID: 1 },
      platform: {
        config: {},
        getCurrentSensorData: vi.fn().mockResolvedValue(rooms),
      },
      sensorAccessory: sensorIn(5, 1, 68, 40),
      Thermostat: { CurrentTemperature: 20, TargetTemperature: 25 },
      HumiditySensor: { CurrentRelativeHumidity: 40 },
      updateHomeKitCharacteristics: vi.fn(),
      debugLog: vi.fn(),
      resideoAPIError: vi.fn(),
      apiError: vi.fn(),
    })
    return tstat
  }

  it('shows the new temperature and humidity of its own room', async () => {
    const tstat = bedroom([
      sensorIn(5, 1, 77, 55),
      sensorIn(6, 2, 50, 90),
    ])

    await tstat.refreshSensorStatus()

    expect(tstat.Thermostat.CurrentTemperature).toBe(25)
    expect(tstat.HumiditySensor.CurrentRelativeHumidity).toBe(55)
    expect(tstat.updateHomeKitCharacteristics).toHaveBeenCalled()
    expect(tstat.apiError).not.toHaveBeenCalled()
  })

  it('leaves a target temperature alone which is still on its way to Resideo', async () => {
    const tstat = bedroom([
      sensorIn(5, 1, 77, 55),
    ])

    await tstat.refreshSensorStatus()

    expect(tstat.Thermostat.CurrentTemperature).toBe(25)
    expect(tstat.Thermostat.TargetTemperature).toBe(25)
  })

  it('keeps the last temperature when the room is missing from the list', async () => {
    const tstat = bedroom([
      sensorIn(6, 2, 50, 90),
    ])

    await tstat.refreshSensorStatus()

    expect(tstat.Thermostat.CurrentTemperature).toBe(20)
    expect(tstat.apiError).not.toHaveBeenCalled()
  })
})
