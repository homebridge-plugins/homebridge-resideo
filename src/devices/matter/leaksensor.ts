/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * leaksensor.ts: homebridge-resideo.
 */
import type { ClusterStates, Device, Part } from './device.js'

import { DeviceURL } from '../../settings.js'
import { hasHumidityReading, hasLeak, NO_LEAK_STATE } from '../leaksensors.js'
import { MatterDevice } from './device.js'

export class MatterLeakSensor extends MatterDevice {
  private statusFromLocations = false
  /** The last one Resideo gave */
  private isLeaking = hasLeak(this.device) ?? false

  protected parts(): Part[] {
    const { deviceTypes } = this.matter
    const { hide_leak, hide_temperature, hide_humidity } = this.device.leaksensor ?? {}
    return [
      ...(hide_leak
        ? []
        : [
            { id: 'leak', displayName: this.displayName, deviceType: deviceTypes.LeakSensor },
          ]),
      ...(hide_temperature
        ? []
        : [
            { id: 'temperature', displayName: 'Temperature', deviceType: deviceTypes.TemperatureSensor },
          ]),
      ...(hide_humidity || !hasHumidityReading(this.device)
        ? []
        : [
            { id: 'humidity', displayName: 'Humidity', deviceType: deviceTypes.HumiditySensor },
          ]),
    ]
  }

  protected states(): Record<string, ClusterStates> {
    const { temperature, humidity } = this.device.currentSensorReadings ?? {}
    return {
      leak: {
        booleanState: { stateValue: this.isLeaking },
      },
      temperature: {
        temperatureMeasurement: {
          measuredValue: hundredths(temperature),
        },
      },
      humidity: {
        relativeHumidityMeasurement: {
          measuredValue: hundredths(humidity ?? this.device.indoorHumidity),
        },
      },
    }
  }

  /** Matter has no "not known" for a leak, so then the detector cannot be reached */
  protected override get isStateKnown(): boolean {
    return Boolean(this.device.leaksensor?.hide_leak) || hasLeak(this.device) !== undefined
  }

  /** The list of devices can leave the leak out, so ask for it instead of waiting for the next poll */
  override async start(): Promise<void> {
    await super.start()
    if (!this.isStateKnown) {
      void this.refresh()
    }
  }

  protected override battery(): ClusterStates {
    const { batteryRemaining } = this.device
    return this.batteryState(batteryRemaining, this.isLowBattery(batteryRemaining))
  }

  protected async fetchStatus(): Promise<void> {
    this.device = {
      ...this.device,
      ...NO_LEAK_STATE,
      ...await this.latestStatus(),
    } as Device
    this.isLeaking = hasLeak(this.device) ?? this.isLeaking
  }

  private async latestStatus(): Promise<Partial<Device>> {
    if (!this.statusFromLocations) {
      try {
        const { data } = await this.platform.httpClient.get<Device>(`${DeviceURL}/waterLeakDetectors/${this.device.deviceID}`, {
          params: { locationId: this.location.locationID },
        })
        return data
      } catch (error) {
        // Some detectors, like the L1, only have a status in the location list (#946)
        if ((error as { status?: number }).status !== 404) {
          throw error
        }
        this.statusFromLocations = true
      }
    }
    const locations = await this.platform.discoverlocations() ?? []
    const found = locations
      .flatMap(location => location.devices ?? [])
      .find(device => String(device.deviceID) === String(this.device.deviceID))
    if (!found) {
      throw new Error('it is missing from the location list')
    }
    return found as Partial<Device>
  }
}

function hundredths(value: number | undefined): number | null {
  return typeof value === 'number'
    ? Math.round(value * 100)
    : null
}
