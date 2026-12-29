/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * leaksensors.ts: homebridge-resideo.
 */
import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'

import type { ResideoPlatform } from '../Platform.HAP.js'
import type { CurrentSensorReadings, devicesConfig, location, resideoDevice } from '../settings.js'

import { interval, Subject } from 'rxjs'
import { skipWhile } from 'rxjs/operators'

import { DeviceURL } from '../settings.js'
import { deviceBase } from './device.js'

/** For an answer which does not say whether there is a leak: the one from before it says nothing about now */
export const NO_LEAK_STATE = { waterPresent: undefined, currentAlarms: undefined }

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */
export class LeakSensor extends deviceBase {
  // Services
  private Battery: {
    Name: CharacteristicValue
    Service: Service
    BatteryLevel: CharacteristicValue
    ChargingState: CharacteristicValue
    StatusLowBattery: CharacteristicValue
  }

  private LeakSensor?: {
    Name: CharacteristicValue
    Service: Service
    StatusActive: CharacteristicValue
    /** Undefined when Resideo does not say it */
    LeakDetected?: CharacteristicValue
  }

  private HumiditySensor?: {
    Name: CharacteristicValue
    Service: Service
    CurrentRelativeHumidity: CharacteristicValue
  }

  private TemperatureSensor?: {
    Name: CharacteristicValue
    Service: Service
    CurrentTemperature: CharacteristicValue
  }

  // Sensor Update
  SensorUpdateInProgress!: boolean
  statusFromLocations = false
  doSensorUpdate!: Subject<void>

  constructor(
    readonly platform: ResideoPlatform,
    accessory: PlatformAccessory,
    location: location,
    device: resideoDevice & devicesConfig,
  ) {
    super(platform, accessory, location, device)

    // this is subject we use to track when we need to POST changes to the Resideo API
    this.doSensorUpdate = new Subject()
    this.SensorUpdateInProgress = false

    // Initialize Battery Service
    accessory.context.Battery = accessory.context.Battery ?? {}
    this.Battery = {
      Name: accessory.context.Battery.Name ?? `${accessory.displayName} Battery`,
      Service: accessory.getService(this.hap.Service.Battery) ?? accessory.addService(this.hap.Service.Battery) as Service,
      BatteryLevel: accessory.context.BatteryLevel ?? 100,
      ChargingState: accessory.context.ChargingState ?? this.hap.Characteristic.ChargingState.NOT_CHARGEABLE,
      StatusLowBattery: accessory.context.StatusLowBattery ?? this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
    }
    accessory.context.Battery = this.Battery as object
    // set the service name, this is what is displayed as the default name on the Home app
    this.Battery.Service
      .setCharacteristic(this.hap.Characteristic.Name, this.Battery.Name)
      .setCharacteristic(this.hap.Characteristic.ChargingState, this.hap.Characteristic.ChargingState.NOT_CHARGEABLE)
      .getCharacteristic(this.hap.Characteristic.BatteryLevel)
      .onGet(() => {
        return this.current(this.Battery.BatteryLevel)
      })

    // Initialize Leak Sensor Service
    if (device.leaksensor?.hide_leak) {
      // Look the service up on the accessory. This used to test `this.LeakSensor`,
      // which nothing has assigned yet at this point in the constructor, so the
      // branch never ran: a service added before the option was turned on stayed
      // in HomeKit for good, with no handlers behind it.
      const existingLeakSensorService = accessory.getService(this.hap.Service.LeakSensor)
      if (existingLeakSensorService) {
        this.debugLog(`${device.deviceClass} ${accessory.displayName} Removing Leak Sensor Service`)
        accessory.removeService(existingLeakSensorService)
      } else {
        this.debugLog(`${this.device.deviceType}: ${accessory.displayName} Leak Sensor Service Not Found`)
      }
    } else {
      this.debugLog(`${device.deviceClass} ${accessory.displayName} Add Leak Sensor Service`)
      accessory.context.LeakSensor = accessory.context.LeakSensor ?? {}
      this.LeakSensor = {
        Name: accessory.context.LeakSensor.Name ?? `${accessory.displayName} Leak Sensor`,
        Service: accessory.getService(this.hap.Service.LeakSensor) ?? accessory.addService(this.hap.Service.LeakSensor) as Service,
        StatusActive: accessory.context.StatusActive ?? false,
      }
      accessory.context.LeakSensor = this.LeakSensor as object

      // Initialize Leak Sensor Characteristic
      this.LeakSensor.Service
        .setCharacteristic(this.hap.Characteristic.Name, this.LeakSensor.Name)
        .getCharacteristic(this.hap.Characteristic.StatusActive)
        .onGet(() => {
          return this.current(this.LeakSensor!.StatusActive)
        })

      this.LeakSensor.Service
        .getCharacteristic(this.hap.Characteristic.LeakDetected)
        .onGet(() => {
          return this.current(this.LeakSensor!.LeakDetected)
        })
    }

    // Initialize Temperature Sensor Service
    if (device.leaksensor?.hide_temperature) {
      // Look the service up on the accessory. This used to test `this.TemperatureSensor`,
      // which nothing has assigned yet at this point in the constructor, so the
      // branch never ran: a service added before the option was turned on stayed
      // in HomeKit for good, with no handlers behind it.
      const existingTemperatureSensorService = accessory.getService(this.hap.Service.TemperatureSensor)
      if (existingTemperatureSensorService) {
        this.debugLog(`${device.deviceClass} ${accessory.displayName} Removing Temperature Sensor Service`)
        accessory.removeService(existingTemperatureSensorService)
      } else {
        this.debugLog(`${this.device.deviceType}: ${accessory.displayName} Temperature Sensor Service Not Found`)
      }
    } else {
      this.debugLog(`${device.deviceClass} ${accessory.displayName} Add Temperature Sensor Service`)
      accessory.context.TemperatureSensor = accessory.context.TemperatureSensor ?? {}
      this.TemperatureSensor = {
        Name: accessory.context.TemperatureSensor.Name ?? `${accessory.displayName} Temperature Sensor`,
        Service: accessory.getService(this.hap.Service.TemperatureSensor) ?? accessory.addService(this.hap.Service.TemperatureSensor) as Service,
        CurrentTemperature: accessory.context.CurrentTemperature ?? 20,
      }
      accessory.context.TemperatureSensor = this.TemperatureSensor as object

      // Initialize Temperature Sensor Characteristic
      this.TemperatureSensor.Service
        .setCharacteristic(this.hap.Characteristic.Name, this.TemperatureSensor.Name)
        .getCharacteristic(this.hap.Characteristic.CurrentTemperature)
        .setProps({
          minValue: -273.15,
          maxValue: 100,
          minStep: 0.1,
        })
        .onGet(async () => {
          return this.current(this.TemperatureSensor!.CurrentTemperature)
        })
    }

    // Initialize Humidity Sensor Service
    if (device.leaksensor?.hide_humidity) {
      // Look the service up on the accessory. This used to test `this.HumiditySensor`,
      // which nothing has assigned yet at this point in the constructor, so the
      // branch never ran: a service added before the option was turned on stayed
      // in HomeKit for good, with no handlers behind it.
      const existingHumiditySensorService = accessory.getService(this.hap.Service.HumiditySensor)
      if (existingHumiditySensorService) {
        this.debugLog(`${device.deviceClass} ${accessory.displayName} Removing Humidity Sensor Service`)
        accessory.removeService(existingHumiditySensorService)
      } else {
        this.debugLog(`${this.device.deviceType}: ${accessory.displayName} Humidity Sensor Service Not Found`)
      }
    } else if (hasHumidityReading(device)) {
      this.debugLog(`${device.deviceClass} ${accessory.displayName} Add Humidity Sensor Service`)
      accessory.context.HumiditySensor = accessory.context.HumiditySensor ?? {}
      this.HumiditySensor = {
        Name: accessory.context.HumiditySensor.Name ?? `${accessory.displayName} Humidity Sensor`,
        Service: accessory.getService(this.hap.Service.HumiditySensor) ?? accessory.addService(this.hap.Service.HumiditySensor) as Service,
        CurrentRelativeHumidity: accessory.context.CurrentRelativeHumidity ?? 50,
      }
      accessory.context.HumiditySensor = this.HumiditySensor as object

      // Initialize Humidity Sensor Characteristic
      this.HumiditySensor.Service
        .setCharacteristic(this.hap.Characteristic.Name, this.HumiditySensor.Name)

      this.HumiditySensor.Service
        .getCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity)
        .setProps({
          minStep: 0.1,
        })
        .onGet(() => {
          return this.current(this.HumiditySensor!.CurrentRelativeHumidity)
        })
    } else {
      this.debugLog(`${device.deviceClass} ${accessory.displayName} Humidity Sensor Service Not Added`)
    }

    this.showListedStatus(() => this.parseStatus())

    // Intial Refresh
    this.refreshStatus()

    // Start an update interval
    this.track(interval(this.deviceRefreshRate * 1000)
      .pipe(skipWhile(() => this.SensorUpdateInProgress))
      .subscribe(async () => {
        await this.refreshStatus()
      }))
  }

  /**
   * Parse the device status from the Resideo api
   */
  async parseStatus(): Promise<void> {
    // Battery Service
    if (this.device.batteryRemaining !== undefined) {
      this.Battery.BatteryLevel = Number(this.device.batteryRemaining)
      this.Battery.Service.getCharacteristic(this.hap.Characteristic.BatteryLevel).updateValue(this.Battery.BatteryLevel)
    }
    if (this.device.batteryRemaining < 15) {
      this.Battery.StatusLowBattery = this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
    } else {
      this.Battery.StatusLowBattery = this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL
    }
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} BatteryLevel: ${this.Battery.BatteryLevel}, StatusLowBattery: ${this.Battery.StatusLowBattery}`)

    // LeakSensor Service
    if (!this.device.leaksensor?.hide_leak) {
      if (this.LeakSensor) {
        // Active
        this.LeakSensor.StatusActive = this.device.hasDeviceCheckedIn ?? false

        const isLeaking = hasLeak(this.device)
        this.LeakSensor.LeakDetected = isLeaking === undefined
          ? undefined
          : Number(isLeaking)
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} StatusActive: ${this.LeakSensor.StatusActive}, LeakDetected: ${this.LeakSensor.LeakDetected}`)
      }
    }

    const currentSensorReadings = this.device.currentSensorReadings as CurrentSensorReadings ?? { temperature: 20, humidity: 50 }

    // Temperature Service
    if (!this.device.leaksensor?.hide_temperature) {
      if (this.TemperatureSensor) {
        this.TemperatureSensor.CurrentTemperature = currentSensorReadings.temperature
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} CurrentTemperature: ${this.TemperatureSensor.CurrentTemperature}°`)
      }
    }

    // Humidity Service
    if (!this.device.leaksensor?.hide_humidity) {
      if (this.HumiditySensor) {
        this.HumiditySensor.CurrentRelativeHumidity = currentSensorReadings.humidity
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} CurrentRelativeHumidity: ${this.HumiditySensor.CurrentRelativeHumidity}%`)
      }
    }
  }

  /**
   * Asks the Resideo Home API for the latest device information
   */
  async refreshStatus(attempt = 0): Promise<void> {
    try {
      let device: any
      if (!this.statusFromLocations) {
        try {
          device = (
            await this.platform.httpClient.get(`${DeviceURL}/waterLeakDetectors/${this.device.deviceID}`, {
              params: {
                locationId: this.location.locationID,
              },
            })
          ).data
        } catch (e: any) {
          // Some detectors, like the L1 set up in the First Alert app, have no
          // status of their own (404), but the account's location list carries
          // the same readings, so read it from there from now on (#946)
          if (e?.status !== 404) {
            throw e
          }
          this.statusFromLocations = true
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} has no status of its own, reading it from the location list instead`)
        }
      }
      if (this.statusFromLocations) {
        device = await this.statusFromLocationList()
      }
      this.debugLog(`(refreshStatus) ${device.deviceClass} device: ${JSON.stringify(device)}`)
      // Keep this device's own settings from the config, like which sensors are hidden
      this.device = {
        ...this.device,
        ...NO_LEAK_STATE,
        ...device,
      }
      await this.parseStatus()
      await this.updateHomeKitCharacteristics()
      this.statusReceived('refreshStatus')
    } catch (e: any) {
      const action = 'refreshStatus'
      this.retry(action, attempt, next => this.refreshStatus(next), () => this.SensorUpdateInProgress)
      this.resideoAPIError(e, action)
      this.statusFailed(action, attempt, e)
    }
  }

  /**
   * Finds this detector in the account's location list
   */
  async statusFromLocationList(): Promise<resideoDevice> {
    const locations = await this.platform.discoverlocations() ?? []
    const device = locations
      .flatMap(location => location.devices ?? [])
      .find(found => String(found.deviceID) === String(this.device.deviceID))
    if (!device) {
      throw new Error(`${this.device.deviceClass} ${this.accessory.displayName} is missing from the location list`)
    }
    return device
  }

  /**
   * Updates the status for each of the HomeKit Characteristics
   */
  async updateHomeKitCharacteristics(): Promise<void> {
    if (this.Battery.BatteryLevel === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} BatteryLevel: ${this.Battery.BatteryLevel}`)
    } else {
      this.Battery.Service.updateCharacteristic(this.hap.Characteristic.BatteryLevel, this.Battery.BatteryLevel)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic BatteryLevel: ${this.Battery.BatteryLevel}`)
    }
    if (this.Battery.StatusLowBattery === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} StatusLowBattery: ${this.Battery.StatusLowBattery}`)
    } else {
      this.Battery.Service.updateCharacteristic(this.hap.Characteristic.StatusLowBattery, this.Battery.StatusLowBattery)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic StatusLowBattery: ${this.Battery.StatusLowBattery}`)
    }
    if (!this.device.leaksensor?.hide_leak) {
      if (this.LeakSensor?.LeakDetected === undefined) {
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} LeakDetected: ${this.LeakSensor?.LeakDetected}`)
      } else {
        this.LeakSensor?.Service.updateCharacteristic(this.hap.Characteristic.LeakDetected, this.LeakSensor?.LeakDetected)
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic LeakDetected: ${this.LeakSensor?.LeakDetected}`)
      }
      if (this.LeakSensor?.StatusActive === undefined) {
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} StatusActive: ${this.LeakSensor?.StatusActive}`)
      } else {
        this.LeakSensor.Service.updateCharacteristic(this.hap.Characteristic.StatusActive, this.LeakSensor?.StatusActive)
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic StatusActive: ${this.LeakSensor?.StatusActive}`)
      }
    }
    if (!this.device.leaksensor?.hide_temperature) {
      if (this.TemperatureSensor?.CurrentTemperature === undefined) {
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} CurrentTemperature: ${this.TemperatureSensor?.CurrentTemperature}`)
      } else {
        this.TemperatureSensor.Service.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, this.TemperatureSensor?.CurrentTemperature)
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CurrentTemperature: ${this.TemperatureSensor!.CurrentTemperature}`)
      }
    }
    if (!this.device.leaksensor?.hide_humidity) {
      if (this.HumiditySensor?.CurrentRelativeHumidity === undefined) {
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} CurrentRelativeHumidity: ${this.HumiditySensor?.CurrentRelativeHumidity}`)
      } else {
        this.HumiditySensor.Service.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, this.HumiditySensor?.CurrentRelativeHumidity)
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CurrentRelativeHumidity: ${this.HumiditySensor?.CurrentRelativeHumidity}`)
      }
    }
  }

  async apiError(e: any): Promise<void> {
    this.Battery.Service.updateCharacteristic(this.hap.Characteristic.BatteryLevel, e)
    this.Battery.Service.updateCharacteristic(this.hap.Characteristic.StatusLowBattery, e)
    if (!this.device.leaksensor?.hide_leak) {
      this.LeakSensor?.Service.updateCharacteristic(this.hap.Characteristic.LeakDetected, e)
      this.LeakSensor?.Service.updateCharacteristic(this.hap.Characteristic.StatusActive, e)
    }
    if (!this.device.leaksensor?.hide_temperature) {
      this.TemperatureSensor?.Service.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, e)
    }
    if (!this.device.leaksensor?.hide_humidity) {
      this.HumiditySensor?.Service.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, e)
    }
  }
}

/**
 * Whether the detector reports a humidity reading. The L1 has no indoorHumidity,
 * only currentSensorReadings.humidity, so the humidity service was never added (#946).
 */
export function hasHumidityReading(device: { indoorHumidity?: number, currentSensorReadings?: { humidity?: number } }): boolean {
  return typeof device.indoorHumidity === 'number' || typeof device.currentSensorReadings?.humidity === 'number'
}

/**
 * Whether there is a leak, or undefined when Resideo does not say it. Some
 * detectors, like the L1, keep waterPresent false and report the leak as an open
 * alarm (#946).
 */
export function hasLeak(device: { waterPresent?: boolean, currentAlarms?: unknown }): boolean | undefined {
  if (device.waterPresent === true || hasOpenLeakAlarm(device)) {
    return true
  }
  return typeof device.waterPresent === 'boolean' || Array.isArray(device.currentAlarms)
    ? false
    : undefined
}

/**
 * Whether the detector has a water leak alarm which is not resolved yet, like
 * `{ "Type": "WaterLeak", "Resolved": null }` (#946).
 */
export function hasOpenLeakAlarm(device: { currentAlarms?: unknown }): boolean {
  if (!Array.isArray(device.currentAlarms)) {
    return false
  }
  return device.currentAlarms.some((alarm: Record<string, unknown> | null) => {
    const type = alarm?.Type ?? alarm?.type
    const resolved = alarm?.Resolved ?? alarm?.resolved
    return typeof type === 'string' && /leak/i.test(type) && (resolved === null || resolved === undefined)
  })
}
