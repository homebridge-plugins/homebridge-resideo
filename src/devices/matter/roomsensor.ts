/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * roomsensor.ts: homebridge-resideo.
 */
import type { ResideoPlatform } from '../../Platform.HAP.js'
import type { location } from '../../settings.js'
import type { ClusterStates, Device, MatterDeviceOptions, Part } from './device.js'
import type { Room } from './thermostat.js'

import { toMatterTemperature } from '../../utils.js'
import { MatterDevice } from './device.js'

export class MatterRoomSensor extends MatterDevice {
  constructor(
    platform: ResideoPlatform,
    location: location,
    device: Device,
    options: MatterDeviceOptions,
    private readonly room: Room,
  ) {
    super(platform, location, device, options)
  }

  protected parts(): Part[] {
    const { deviceTypes } = this.matter
    const { hide_temperature, hide_occupancy, hide_humidity } = this.device.thermostat?.roomsensor ?? {} as Record<string, boolean | undefined>
    return [
      ...(hide_temperature
        ? []
        : [
            { id: 'temperature', displayName: 'Temperature', deviceType: deviceTypes.TemperatureSensor },
          ]),
      ...(hide_occupancy
        ? []
        : [
            { id: 'occupancy', displayName: 'Occupancy', deviceType: deviceTypes.MotionSensor },
          ]),
      ...(hide_humidity
        ? []
        : [
            { id: 'humidity', displayName: 'Humidity', deviceType: deviceTypes.HumiditySensor },
          ]),
    ]
  }

  protected states(): Record<string, ClusterStates> {
    const { indoorTemperature, indoorHumidity, occupancyDet } = this.room.sensor.accessoryValue ?? {}
    return {
      temperature: {
        temperatureMeasurement: {
          measuredValue: typeof indoorTemperature === 'number'
            ? toMatterTemperature(indoorTemperature, 1, this.platform.config.options?.convertUnits)
            : null,
        },
      },
      occupancy: {
        occupancySensing: {
          occupancy: { occupied: occupancyDet === true },
        },
      },
      humidity: {
        relativeHumidityMeasurement: {
          measuredValue: typeof indoorHumidity === 'number'
            ? Math.round(indoorHumidity * 100)
            : null,
        },
      },
    }
  }

  protected override battery(): ClusterStates {
    // Resideo only says whether the battery is fine, not how full it is
    const { batteryStatus } = this.room.sensor.accessoryValue ?? {}
    return this.batteryState(undefined, typeof batteryStatus === 'string' && !batteryStatus.startsWith('Ok'))
  }

  protected async fetchStatus(): Promise<void> {
    const { sensor, group } = this.room
    const rooms = await this.platform.getCurrentSensorData(this.location, this.device, group)
    const latest = rooms[sensor.roomId]?.[sensor.accessoryId]
    if (!latest) {
      throw new Error('it is missing from the room list')
    }
    this.room.sensor = latest
  }
}
