/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * thermostats.ts: homebridge-resideo.
 */
import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'

import type { ResideoPlatform } from '../Platform.HAP.js'
import type { devicesConfig, fanStatus, location, payload, resideoDevice, roomPriorityStatus } from '../settings.js'
import type { CommandQueue } from './matter/command-queue.js'
import type { CurrentMode } from './shared-thermostat.js'
import type { ThermostatValues } from './thermostat-change.js'

// import { request } from 'undici';
import { interval, Subject } from 'rxjs'
import { debounceTime, skipWhile, take, tap } from 'rxjs/operators'

import { noResponse } from '../no-response.js'
import { DeviceURL } from '../settings.js'
import { HomeKitModes, ResideoModes, toCelsiusWithOverride, toFahrenheit } from '../utils.js'
import { deviceBase } from './device.js'
import { sharedThermostat, withCurrentMode } from './shared-thermostat.js'
import { shownMode, withChange } from './thermostat-change.js'

/** What a controller can change on the fan */
interface FanValues {
  Active: CharacteristicValue
  TargetFanState: CharacteristicValue
}

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */
export class Thermostats extends deviceBase {
  // Services
  private Thermostat: {
    Name: CharacteristicValue
    Service: Service
    TargetTemperature: CharacteristicValue
    CurrentTemperature: CharacteristicValue
    TemperatureDisplayUnits: CharacteristicValue
    TargetHeatingCoolingState?: CharacteristicValue
    CurrentHeatingCoolingState?: CharacteristicValue
    CoolingThresholdTemperature: CharacteristicValue
    HeatingThresholdTemperature: CharacteristicValue
  }

  private Fan?: {
    Name: CharacteristicValue
    Service: Service
    Active: CharacteristicValue
    TargetFanState: CharacteristicValue
  }

  private HumiditySensor?: {
    Name: CharacteristicValue
    Service: Service
    CurrentRelativeHumidity: CharacteristicValue
  }

  private StatefulProgrammableSwitch?: {
    Name: CharacteristicValue
    Service: Service
    ProgrammableSwitchEvent: CharacteristicValue
    ProgrammableSwitchOutputState: CharacteristicValue
  }

  // Config
  thermostatSetpointStatus!: string

  // Thermostat Updates
  private readonly thermostatChanges: CommandQueue<ThermostatValues>

  // Fan Updates
  fanStatus!: fanStatus
  private readonly fanChanges: CommandQueue<FanValues>

  // Room Updates - T9 Only
  roomPriorityStatus!: roomPriorityStatus
  roomUpdateInProgress!: boolean
  doRoomUpdate!: Subject<void>

  constructor(
    readonly platform: ResideoPlatform,
    accessory: PlatformAccessory,
    location: location,
    device: resideoDevice & devicesConfig,
  ) {
    super(platform, accessory, location, device)

    this.getThermostatConfigSettings(accessory, device)

    // this is subject we use to track when we need to POST Room Priority changes to the Resideo API for Room Changes - T9 Only
    this.doRoomUpdate = new Subject()
    this.roomUpdateInProgress = false
    // The mode and temperatures which still have to go to the Resideo API
    this.thermostatChanges = this.commandQueue<ThermostatValues>('pushChanges', wanted => this.pushChanges(wanted), () => {
      this.track(interval(15000)
        .pipe(skipWhile(() => this.thermostatUpdateInProgress))
        .pipe(take(this.deviceMaxRetries))
        .subscribe(async () => {
          await this.refreshStatus()
        }))
    })
    // The fan changes which still have to go to the Resideo API
    this.fanChanges = this.commandQueue<FanValues>('pushFanChanges', async (wanted) => {
      try {
        await this.pushFanChanges(wanted)
      } catch (e) {
        this.platform.refreshAccessToken()
        throw e
      }
    }, () => {
      this.track(interval(this.deviceDelayBetweenRetries)
        .pipe(skipWhile(() => this.thermostatUpdateInProgress))
        .pipe(take(this.deviceMaxRetries))
        .subscribe(async () => {
          await this.refreshStatus()
        }))
    })

    // Initialize Thermostat Service
    accessory.context.Thermostat = accessory.context.Thermostat ?? {}
    this.Thermostat = {
      Name: accessory.context.Thermostat.Name ?? accessory.displayName,
      Service: accessory.getService(this.hap.Service.Thermostat) ?? this.accessory.addService(this.hap.Service.Thermostat) as Service,
      TargetTemperature: accessory.context.TargetTemperature ?? 20,
      CurrentTemperature: accessory.context.CurrentTemperature ?? 20,
      // The temperature limits below need the unit, so it cannot wait for the first status
      TemperatureDisplayUnits: device.units === undefined
        ? accessory.context.TemperatureDisplayUnits
        : device.units === 'Celsius'
          ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
          : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT,
      CoolingThresholdTemperature: accessory.context.CoolingThresholdTemperature ?? 20,
      HeatingThresholdTemperature: accessory.context.HeatingThresholdTemperature ?? 22,
    }
    accessory.context.Thermostat = this.Thermostat as object

    // Service Name
    this.Thermostat.Service
      .setCharacteristic(this.hap.Characteristic.Name, this.Thermostat.Name)
      .getCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits)
      .onGet(() => {
        this.Thermostat.TemperatureDisplayUnits = device.units === 'Celsius'
          ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
          : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT
        accessory.context.TemperatureDisplayUnits = this.Thermostat.TemperatureDisplayUnits
        this.debugLog(`${this.device.deviceClass} ${accessory.displayName} TemperatureDisplayUnits: ${this.Thermostat.TemperatureDisplayUnits}`)
        return this.current(this.Thermostat.TemperatureDisplayUnits)
      })
      .onSet(this.setTemperatureDisplayUnits.bind(this))

    // Set Min and Max
    if (device.minHeatSetpoint && device.maxHeatSetpoint) {
      this.debugLog(`${this.device.deviceClass} ${accessory.displayName} minHeatSetpoint: ${device.minHeatSetpoint}, maxHeatSetpoint: ${device.maxHeatSetpoint}, TemperatureDisplayUnits: ${this.Thermostat.TemperatureDisplayUnits}`)
      const minValue = toCelsiusWithOverride(device.minHeatSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
      const maxValue = toCelsiusWithOverride(device.maxHeatSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
      this.debugLog(`${this.device.deviceClass} ${accessory.displayName} minValue: ${minValue}, maxValue: ${maxValue}`)
      if (device.changeableValues!.heatCoolMode === 'Heat') {
        this.debugLog(`${device.deviceClass} ${accessory.displayName} is in "${device.changeableValues?.heatCoolMode}" mode`)
        this.Thermostat.Service
          .getCharacteristic(this.hap.Characteristic.TargetTemperature)
          .setProps({
            minValue,
            maxValue,
            minStep: 0.1,
          })
          .onGet(() => {
            return this.current(this.Thermostat.TargetTemperature)
          })
        this.debugWarnLog(`${device.deviceClass} ${accessory.displayName} (HEAT) Min Heat Setpoint: ${device.minHeatSetpoint}. Max Heat Setpoint: ${device.maxHeatSetpoint} TemperatureDisplayUnits: ${this.Thermostat.TemperatureDisplayUnits}`)
      } else {
        this.debugLog(`${device.deviceClass} ${accessory.displayName} is in "${device.changeableValues?.heatCoolMode}" mode`)
        this.Thermostat.Service
          .getCharacteristic(this.hap.Characteristic.TargetTemperature)
          .setProps({
            minValue,
            maxValue,
            minStep: 0.1,
          })
          .onGet(() => {
            return this.current(this.Thermostat.TargetTemperature)
          })
        this.debugWarnLog(`${device.deviceClass} ${accessory.displayName} (NOT HEAT) Min Heat Setpoint: ${device.minHeatSetpoint}. Max Heat Setpoint: ${device.maxHeatSetpoint} TemperatureDisplayUnits: ${this.Thermostat.TemperatureDisplayUnits}`)
      }
    }

    // The value property of TargetHeaterCoolerState must be one of the following:
    // AUTO = 3; HEAT = 1; COOL = 2; OFF = 0;
    // Set control bindings
    const TargetState = [4]
    TargetState.pop()
    if (this.device.allowedModes?.includes('Cool')) {
      TargetState.push(this.hap.Characteristic.TargetHeatingCoolingState.COOL)
    }
    if (this.device.allowedModes?.includes('Heat')) {
      TargetState.push(this.hap.Characteristic.TargetHeatingCoolingState.HEAT)
    }
    if (this.device.allowedModes?.includes('Off')) {
      TargetState.push(this.hap.Characteristic.TargetHeatingCoolingState.OFF)
    }
    if (this.device.allowedModes?.includes('Auto') || this.device.thermostat?.show_auto) {
      TargetState.push(this.hap.Characteristic.TargetHeatingCoolingState.AUTO)
    }
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} allowedModes: ${this.device.allowedModes}`)
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Only Show These Modes: ${JSON.stringify(TargetState)}`)

    this.Thermostat.Service
      .getCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState)
      .setProps({
        // All of them for a thermostat which does not say what it has
        validValues: TargetState.length > 0
          ? TargetState
          : [0, 1, 2, 3],
      })
      .onGet(() => {
        return this.current(this.Thermostat.TargetHeatingCoolingState)
      })
      .onSet(this.setTargetHeatingCoolingState.bind(this))

    this.Thermostat.Service
      .getCharacteristic(this.hap.Characteristic.CurrentHeatingCoolingState)
      .onGet(() => {
        return this.current(this.Thermostat.CurrentHeatingCoolingState)
      })

    this.Thermostat.Service
      .getCharacteristic(this.hap.Characteristic.HeatingThresholdTemperature)
      .onGet(() => {
        return this.current(this.Thermostat.HeatingThresholdTemperature)
      })
      .onSet(this.setHeatingThresholdTemperature.bind(this))

    this.Thermostat.Service
      .getCharacteristic(this.hap.Characteristic.CoolingThresholdTemperature)
      .onGet(() => {
        return this.current(this.Thermostat.CoolingThresholdTemperature)
      })
      .onSet(this.setCoolingThresholdTemperature.bind(this))

    this.Thermostat.Service
      .getCharacteristic(this.hap.Characteristic.TargetTemperature)
      .onGet(() => {
        return this.current(this.Thermostat.TargetTemperature)
      })
      .onSet(this.setTargetTemperature.bind(this))

    // Initialize Fan Service
    if (device.thermostat?.hide_fan) {
      // Look the service up on the accessory. This used to test `this.Fan`,
      // which nothing has assigned yet at this point in the constructor, so the
      // branch never ran: a service added before the option was turned on stayed
      // in HomeKit for good, with no handlers behind it.
      const existingFanService = accessory.getService(this.hap.Service.Fanv2)
      if (existingFanService) {
        this.debugLog(`${this.device.deviceType}: ${accessory.displayName} Removing Fan Service`)
        accessory.removeService(existingFanService)
      } else {
        this.debugLog(`${this.device.deviceType}: ${accessory.displayName} Fan Service Not Found`)
      }
    } else if (device.settings?.fan) {
      this.debugLog(`${device.deviceClass} ${accessory.displayName} Available Fan Settings ${JSON.stringify(device.settings.fan)}`)
      accessory.context.Fan = accessory.context.Fan ?? {}
      this.Fan = {
        Name: accessory.context.Fan.Name ?? `${accessory.displayName} Fan`,
        Service: accessory.getService(this.hap.Service.Fanv2) ?? accessory.addService(this.hap.Service.Fanv2) as Service,
        Active: accessory.context.Active ?? this.hap.Characteristic.Active.ACTIVE,
        TargetFanState: accessory.context.TargetFanState ?? this.hap.Characteristic.TargetFanState.MANUAL,
      }
      accessory.context.Fan = this.Fan as object
      if (device.settings.fan.changeableValues?.mode) {
        this.fanStatus = { changeableValues: device.settings.fan.changeableValues }
      }

      // Initialize Fan Characteristic
      this.Fan.Service
        .setCharacteristic(this.hap.Characteristic.Name, this.Fan.Name)
        .getCharacteristic(this.hap.Characteristic.Active)
        .onGet(() => {
          return this.current(this.Fan!.Active)
        })
        .onSet(this.setActive.bind(this))

      this.Fan.Service
        .getCharacteristic(this.hap.Characteristic.TargetFanState)
        .onGet(() => {
          return this.current(this.Fan!.TargetFanState)
        })
        .onSet(this.setTargetFanState.bind(this))
    } else {
      this.debugLog(`${device.deviceClass} ${accessory.displayName} Fanv2 Service Not Added`)
    }

    // Initialize Humidity Sensor Service
    if (device.thermostat?.hide_humidity) {
      // Look the service up on the accessory. This used to test `this.HumiditySensor`,
      // which nothing has assigned yet at this point in the constructor, so the
      // branch never ran: a service added before the option was turned on stayed
      // in HomeKit for good, with no handlers behind it.
      const existingHumiditySensorService = accessory.getService(this.hap.Service.HumiditySensor)
      if (existingHumiditySensorService) {
        this.debugLog(`${this.device.deviceType}: ${accessory.displayName} Removing Humidity Sensor Service`)
        accessory.removeService(existingHumiditySensorService)
      } else {
        this.debugLog(`${this.device.deviceType}: ${accessory.displayName} Humidity Sensor Service Not Found`)
      }
    } else if (device.indoorHumidity) {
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

    // Initialize StatefulProgrammableSwitch property. The `statefulStatus` option
    // is offered in the settings but was read nowhere, so the switch was added to
    // every thermostat whether the owner had asked for it or not.
    if (device.thermostat?.statefulStatus) {
      accessory.context.StatefulProgrammableSwitch = accessory.context.StatefulProgrammableSwitch ?? {}
      this.StatefulProgrammableSwitch = {
        Name: accessory.context.StatefulProgrammableSwitch.Name ?? accessory.displayName,
        Service: accessory.getService(this.hap.Service.StatefulProgrammableSwitch) ?? accessory.addService(this.hap.Service.StatefulProgrammableSwitch) as Service,
        ProgrammableSwitchEvent: accessory.context.ProgrammableSwitchEvent ?? this.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS,
        ProgrammableSwitchOutputState: accessory.context.ProgrammableSwitchOutputState ?? 0,
      }
      accessory.context.StatefulProgrammableSwitch = this.StatefulProgrammableSwitch as object

      this.StatefulProgrammableSwitch.Service
        .setCharacteristic(this.hap.Characteristic.Name, this.StatefulProgrammableSwitch.Name)
        .getCharacteristic(this.hap.Characteristic.ProgrammableSwitchEvent)
        .setProps({
          validValues: [this.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS],
        })
        .onGet(() => {
          return this.StatefulProgrammableSwitch!.ProgrammableSwitchEvent
        })

      this.StatefulProgrammableSwitch.Service
        .getCharacteristic(this.hap.Characteristic.ProgrammableSwitchOutputState)
        .onGet(() => {
          return this.StatefulProgrammableSwitch!.ProgrammableSwitchOutputState
        })
        .onSet(this.handleProgrammableSwitchOutputStateSet.bind(this))
    } else {
      const existingStatefulService = accessory.getService(this.hap.Service.StatefulProgrammableSwitch)
      if (existingStatefulService) {
        this.debugLog(`${device.deviceClass} ${accessory.displayName} Removing Stateful Programmable Switch Service`)
        accessory.removeService(existingStatefulService)
      }
    }

    this.showListedStatus(() => this.parseStatus())

    // Intial Refresh
    this.refreshStatus()

    // Start an update interval
    this.track(interval(this.deviceRefreshRate * 1000)
      .pipe(skipWhile(() => this.thermostatUpdateInProgress))
      .subscribe(async () => {
        await this.refreshStatus()
      }))

    // Watch for thermostat change events
    // We put in a debounce of 100ms so we don't make duplicate calls
    if (device.thermostat?.roompriority?.deviceType === 'Thermostat' && device.deviceModel === 'T9-T10') {
      this.doRoomUpdate
        .pipe(
          tap(() => {
            this.roomUpdateInProgress = true
          }),
          debounceTime(this.devicePushRate * 500),
        )
        .subscribe(async () => {
          await this.pushOrRetry('pushRoomChanges')
          this.roomUpdateInProgress = false
          // Refresh the status from the API
          this.track(interval(this.deviceDelayBetweenRetries)
            .pipe(skipWhile(() => this.thermostatUpdateInProgress))
            .pipe(take(this.deviceMaxRetries))
            .subscribe(async () => {
              await this.refreshStatus()
            }))
        })
    }
  }

  /** Whether a change of the mode or a temperature is not at Resideo yet */
  private get thermostatUpdateInProgress(): boolean {
    return this.thermostatChanges.busy
  }

  /**
   * Send a change to Resideo. A failure must not get out of here: nothing waits
   * for a retry, so that would stop Homebridge.
   */
  private async pushOrRetry(action: 'pushRoomChanges', attempt = 0): Promise<void> {
    try {
      await this[action]()
    } catch (e: any) {
      this.retry(action, attempt, next => this.pushOrRetry(action, next), () => this.thermostatUpdateInProgress)
      this.resideoAPIError(e, action)
      this.platform.refreshAccessToken()
      this.apiError(e)
    }
  }

  /**
   * Parse the device status from the Resideo api
   */
  async parseStatus(): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus`)
    if (this.device.units === 'Fahrenheit') {
      this.Thermostat.TemperatureDisplayUnits = this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus TemperatureDisplayUnits: ${this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT}`)
    }
    if (this.device.units === 'Celsius') {
      this.Thermostat.TemperatureDisplayUnits = this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus TemperatureDisplayUnits: ${this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS}`)
    }

    this.Thermostat.CurrentTemperature = toCelsiusWithOverride(this.device.indoorTemperature!, 1, this.platform.config.options?.convertUnits)
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus CurrentTemperature: ${toCelsiusWithOverride(this.device.indoorTemperature!, 1, this.platform.config.options?.convertUnits)}`)

    if (this.device.indoorHumidity) {
      if (this.HumiditySensor) {
        this.HumiditySensor.CurrentRelativeHumidity = this.device.indoorHumidity
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus CurrentRelativeHumidity: ${this.HumiditySensor.CurrentRelativeHumidity}`)
      }
    }

    if (this.device.changeableValues!.heatSetpoint > 0) {
      this.Thermostat.HeatingThresholdTemperature = toCelsiusWithOverride(this.device.changeableValues!.heatSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus HeatingThresholdTemperature: ${toCelsiusWithOverride(this.device.changeableValues!.heatSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)}`)
    }

    if (this.device.changeableValues!.coolSetpoint > 0) {
      this.Thermostat.CoolingThresholdTemperature = toCelsiusWithOverride(this.device.changeableValues!.coolSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus CoolingThresholdTemperature: ${toCelsiusWithOverride(this.device.changeableValues!.coolSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)}`)
    }

    this.Thermostat.TargetHeatingCoolingState = shownMode(this.device)
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus TargetHeatingCoolingState: ${this.Thermostat.TargetHeatingCoolingState}`)

    /**
     * The CurrentHeatingCoolingState is either 'Heat', 'Cool', or 'Off'
     * CurrentHeatingCoolingState =  OFF = 0, HEAT = 1, COOL = 2
     */
    switch (this.device.operationStatus!.mode) {
      case 'Heat':
        this.Thermostat.CurrentHeatingCoolingState = this.hap.Characteristic.CurrentHeatingCoolingState.HEAT
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus Currently Mode (HEAT): ${this.device.operationStatus!.mode}(${this.Thermostat.CurrentHeatingCoolingState})`)
        break
      case 'Cool':
        this.Thermostat.CurrentHeatingCoolingState = this.hap.Characteristic.CurrentHeatingCoolingState.COOL
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus Currently Mode (COOL): ${this.device.operationStatus!.mode}(${this.Thermostat.CurrentHeatingCoolingState})`)
        break
      default:
        this.Thermostat.CurrentHeatingCoolingState = this.hap.Characteristic.CurrentHeatingCoolingState.OFF
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus Currently Mode (OFF): ${this.device.operationStatus!.mode}(${this.Thermostat.CurrentHeatingCoolingState})`)
    }

    // Set the TargetTemperature value based on the current mode
    if (this.Thermostat.TargetHeatingCoolingState === this.hap.Characteristic.TargetHeatingCoolingState.HEAT) {
      if (this.device.changeableValues!.heatSetpoint > 0) {
        this.Thermostat.TargetTemperature = toCelsiusWithOverride(this.device.changeableValues!.heatSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus TargetTemperature (HEAT): ${toCelsiusWithOverride(this.device.changeableValues!.heatSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)})`)
      }
    } else {
      if (this.device.changeableValues) {
        if (this.device.changeableValues.coolSetpoint > 0) {
          this.Thermostat.TargetTemperature = toCelsiusWithOverride(this.device.changeableValues.coolSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} parseStatus TargetTemperature (OFF/COOL): ${toCelsiusWithOverride(this.device.changeableValues.coolSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)})`)
        }
      }
    }

    // Set the Target Fan State
    if (this.device.settings?.fan && !this.device.thermostat?.hide_fan) {
      if (this.Fan) {
        if (this.fanStatus) {
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} fanStatus: ${JSON.stringify(this.fanStatus)}`)
          this.parseFanMode(this.fanStatus.changeableValues.mode)
        }
      }
    }

    // Set the Room Priority Status - T9 Only
    if (this.device.thermostat?.roompriority?.deviceType === 'Thermostat' && this.device.deviceModel === 'T9-T10') {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} roomPriorityStatus: ${JSON.stringify(this.roomPriorityStatus)}`)
    }
  }

  private parseFanMode(mode: string): void {
    if (!this.Fan) {
      return
    }
    if (mode === 'Auto') {
      this.Fan.TargetFanState = this.hap.Characteristic.TargetFanState.AUTO
      this.Fan.Active = this.hap.Characteristic.Active.INACTIVE
    } else if (mode === 'On') {
      this.Fan.TargetFanState = this.hap.Characteristic.TargetFanState.MANUAL
      this.Fan.Active = this.hap.Characteristic.Active.ACTIVE
    } else if (mode === 'Circulate') {
      this.Fan.TargetFanState = this.hap.Characteristic.TargetFanState.MANUAL
      this.Fan.Active = this.hap.Characteristic.Active.INACTIVE
    }
  }

  /**
   * Asks the Resideo Home API for the latest device information
   */
  async refreshStatus(attempt = 0): Promise<void> {
    const { changesMade } = this
    try {
      const device: any = await this.getDeviceStatus()
      const fanStatus: any = await this.getFanStatus()
      const roomPriorityStatus: any = await this.getRoomPriorityStatus()
      // Resideo accepted a change in the meantime, so this is from before it
      if (changesMade !== this.changesMade) {
        this.statusReceived('refreshStatus')
        return
      }
      // Keep this device's own settings from the config, like the fan mode mapping (#949)
      this.device = {
        ...this.device,
        ...device,
      }
      this.fanStatus = fanStatus
      this.roomPriorityStatus = roomPriorityStatus
      await this.parseStatus()
      await this.updateHomeKitCharacteristics()
      this.statusReceived('refreshStatus')
    } catch (e: any) {
      const action = 'refreshStatus'
      this.retry(action, attempt, next => this.refreshStatus(next), () => this.thermostatUpdateInProgress)
      this.resideoAPIError(e, action)
      this.statusFailed(action, attempt, e)
    }
  }

  private async getDeviceStatus() {
    const device: any = (
      await this.platform.httpClient.get(`${DeviceURL}/thermostats/${this.device.deviceID}`, {
        params: {
          locationId: this.location.locationID,
        },
      })
    ).data
    this.debugLog(`(refreshStatus) ${device.deviceClass} device: ${JSON.stringify(device)}`)
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} refreshStatus for ${this.device.name} from Resideo API: ${JSON.stringify(this.device.changeableValues)}`)
    return device
  }

  private async getRoomPriorityStatus() {
    if (this.device.thermostat?.roompriority?.deviceType === 'Thermostat' && this.device.deviceModel === 'T9-T10') {
      const roompriority: any = (
        await this.platform.httpClient.get(`${DeviceURL}/thermostats/${this.device.deviceID}/priority`, {
          params: {
            locationId: this.location.locationID,
          },
        })
      ).data
      this.debugLog(`Thermostat: ${this.accessory.displayName} Priority: ${JSON.stringify(roompriority.data)}`)
      const action = 'refreshRoomPriority'
      await this.statusCode(200, action)
      return roompriority
    }
  }

  private async getFanStatus() {
    if (this.device.settings?.fan && !this.device.thermostat?.hide_fan) {
      const fan: any = (
        await this.platform.httpClient.get(`${DeviceURL}/thermostats/${this.device.deviceID}/fan`, {
          params: {
            locationId: this.location.locationID,
          },
        })
      ).data
      const action = 'refreshFanStatus'
      await this.statusCode(200, action)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} (refreshFanStatus) fanMode: ${JSON.stringify(fan)}`)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} fanMode: ${JSON.stringify(fan)}`)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} refreshStatus for ${this.device.name} Fan from Resideo Fan API: ${JSON.stringify(fan)}`)
      return fan
    }
    return null
  }

  /**
   * Pushes the requested changes to the Resideo API, with the mode the thermostat has now
   */
  private async pushChanges(wanted: Partial<ThermostatValues>): Promise<void> {
    // Its request has no mode in it
    if (this.takesOnlyTarget) {
      await this.sendChanges(wanted)
      return
    }
    const mode = wanted.TargetHeatingCoolingState === undefined
      ? undefined
      : await this.ResideoMode(wanted.TargetHeatingCoolingState)
    await sharedThermostat(this.platform, this.device.deviceID).change(mode, async () => {
      const { data } = await this.platform.httpClient.get<resideoDevice>(`${DeviceURL}/thermostats/${this.device.deviceID}`, {
        params: { locationId: this.location.locationID },
      })
      return data
    }, current => this.sendChanges(wanted, current))
  }

  /**
   * Sends the changes, and shows them once Resideo has them
   */
  private async sendChanges(wanted: Partial<ThermostatValues>, current?: CurrentMode): Promise<void> {
    if (current) {
      this.device = withCurrentMode(this.device, current)
      this.Thermostat.TargetHeatingCoolingState = shownMode(this.device)
    }
    const next = withChange(this.Thermostat, wanted)
    const payload = {} as payload
    // Only include mode on certain models
    switch (this.device.deviceModel) {
      case 'Unknown':
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} didn't send TargetHeatingCoolingState, Model:  ${this.device.deviceModel}`)
        break
      default:
        payload.mode = await this.ResideoMode(wanted.TargetHeatingCoolingState)
        this.debugLog(
          `${this.device.deviceClass} ${this.accessory.displayName} send TargetHeatingCoolingState: ${payload.mode}`,
        )
    }

    // Only include thermostatSetpointStatus on certain models
    switch (this.device.deviceModel) {
      case 'Round':
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} didn't send thermostatSetpointStatus, Model: ${this.device.deviceModel}`)
        break
      default:
        this.pushChangesthermostatSetpointStatus()
        payload.thermostatSetpointStatus = this.thermostatSetpointStatus
        if (this.thermostatSetpointStatus === 'TemporaryHold') {
          this.warnLog(
            `${this.device.deviceClass} ${this.accessory.displayName} send thermostatSetpointStatus: `
            + `${payload.thermostatSetpointStatus}, Model: ${this.device.deviceModel}`,
          )
        } else {
          this.debugLog(
            `${this.device.deviceClass} ${this.accessory.displayName} send thermostatSetpointStatus: `
            + `${payload.thermostatSetpointStatus}, Model: ${this.device.deviceModel}`,
          )
        }
    }

    switch (this.device.deviceModel) {
      case 'Round':
      case 'D6':
        if (this.deviceLogging.includes('debug')) {
          this.warnLog(`${this.device.deviceClass} ${this.accessory.displayName} set autoChangeoverActive, Model: ${this.device.deviceModel}`)
        }
        // for Round  the 'Auto' feature is enabled via the special mode so only flip this bit when
        // the heating/cooling state is set to  `Auto
        if (payload.mode === ResideoModes.Auto) {
          payload.autoChangeoverActive = true
          this.debugLog(
            `${this.device.deviceClass} ${this.accessory.displayName} Heating/Cooling state set to Auto for`
            + ` Model: ${this.device.deviceModel}, Force autoChangeoverActive: ${payload.autoChangeoverActive}`,
          )
        } else {
          payload.autoChangeoverActive = this.device.changeableValues?.autoChangeoverActive
          this.debugLog(
            `${this.device.deviceClass} ${this.accessory.displayName} Heating/cooling state not set to Auto for`
            + ` Model: ${this.device.deviceModel}, Using device setting`
            + ` autoChangeoverActive: ${this.device.changeableValues!.autoChangeoverActive}`,
          )
        }
        break
      case 'Unknown':
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} do not send autoChangeoverActive, Model: ${this.device.deviceModel}`)
        break
      default:
        payload.autoChangeoverActive = this.device.changeableValues!.autoChangeoverActive
        this.debugLog(
          `${this.device.deviceClass} ${this.accessory.displayName} set autoChangeoverActive to ${this.device.changeableValues!.autoChangeoverActive} for Model: ${this.device.deviceModel}`,
        )
    }

    switch (this.device.deviceModel) {
      case 'Unknown':
        next.TargetTemperature = wanted.TargetTemperature ?? this.Thermostat.TargetTemperature
        this.errorLog(JSON.stringify(this.device))
        payload.thermostatSetpoint = toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        switch (this.device.units) {
          case 'Fahrenheit':
            payload.unit = 'Fahrenheit'
            break
          case 'Celsius':
            payload.unit = 'Celsius'
            break
        }
        this.successLog(
          `${this.device.deviceClass} ${this.accessory.displayName} sent request to Resideo API thermostatSetpoint: ${payload.thermostatSetpoint}, unit: ${payload.unit}`,
        )

        break
      default:
        // Set the heat and cool set point value based on the selected mode
        switch (next.TargetHeatingCoolingState) {
          case this.hap.Characteristic.TargetHeatingCoolingState.HEAT:
            payload.heatSetpoint = toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
            payload.coolSetpoint = toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
            this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState (HEAT): ${next.TargetHeatingCoolingState}, TargetTemperature: ${toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} heatSetpoint, CoolingThresholdTemperature: ${toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} coolSetpoint`)
            break
          case this.hap.Characteristic.TargetHeatingCoolingState.COOL:
            payload.coolSetpoint = toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
            payload.heatSetpoint = toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
            this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState (COOL): ${next.TargetHeatingCoolingState}, TargetTemperature: ${toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} coolSetpoint, CoolingThresholdTemperature: ${toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} heatSetpoint`)
            break
          case this.hap.Characteristic.TargetHeatingCoolingState.AUTO:
            payload.coolSetpoint = toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
            payload.heatSetpoint = toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
            this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState (AUTO): ${next.TargetHeatingCoolingState}, CoolingThresholdTemperature: ${toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} coolSetpoint, HeatingThresholdTemperature: ${toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} heatSetpoint`)
            break
          default:
            payload.coolSetpoint = toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
            payload.heatSetpoint = toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
            this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState (OFF): ${next.TargetHeatingCoolingState}, CoolingThresholdTemperature: ${toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} coolSetpoint, HeatingThresholdTemperature: ${toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} heatSetpoint`)
        }
        this.successLog(`${this.device.deviceClass} ${this.accessory.displayName} set request (${JSON.stringify(payload)}) to Resideo API.`)
    }

    // Attempt to make the API request
    await this.platform.httpClient.post(`${DeviceURL}/thermostats/${this.device.deviceID}`, payload, {
      params: {
        locationId: this.location.locationID,
      },
    })
    this.changesMade += 1
    this.keepChanges(next, payload)
    const action = 'pushChanges'
    await this.statusCode(200, action)
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} pushChanges: ${JSON.stringify(payload)}`)
    await this.updateHomeKitCharacteristics()
  }

  /** What Resideo has now, until it is asked again */
  private keepChanges(next: ThermostatValues, { mode, heatSetpoint, coolSetpoint }: payload): void {
    Object.assign(this.Thermostat, next)
    const changeableValues = this.device.changeableValues!
    this.device = {
      ...this.device,
      changeableValues: {
        ...changeableValues,
        mode: mode ?? changeableValues.mode,
        heatSetpoint: heatSetpoint ?? changeableValues.heatSetpoint,
        coolSetpoint: coolSetpoint ?? changeableValues.coolSetpoint,
      },
    }
  }

  async ResideoMode(wanted?: CharacteristicValue) {
    // The mode stays as Resideo gave it when only a temperature changes
    if (wanted === undefined) {
      return this.device.changeableValues!.mode
    }
    let resideoMode: string
    switch (wanted) {
      case this.hap.Characteristic.TargetHeatingCoolingState.HEAT:
        resideoMode = ResideoModes.Heat
        break
      case this.hap.Characteristic.TargetHeatingCoolingState.COOL:
        resideoMode = ResideoModes.Cool
        break
      case this.hap.Characteristic.TargetHeatingCoolingState.AUTO:
        resideoMode = ResideoModes.Auto
        break
      case this.hap.Characteristic.TargetHeatingCoolingState.OFF:
        resideoMode = ResideoModes.Off
        break
      default:
        resideoMode = 'Unknown'
        this.debugErrorLog(`${this.device.deviceClass} ${this.accessory.displayName} Unknown TargetHeatingCoolingState: ${wanted}`)
    }
    return resideoMode
  }

  async pushChangesthermostatSetpointStatus(): Promise<void> {
    if (this.thermostatSetpointStatus) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} thermostatSetpointStatus config set to ${this.thermostatSetpointStatus}`)
    } else {
      this.thermostatSetpointStatus = 'PermanentHold'
      this.accessory.context.thermostatSetpointStatus = this.thermostatSetpointStatus
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} thermostatSetpointStatus config not set`)
    }
  }

  /**
   * Pushes the requested changes for Room Priority to the Resideo API
   */
  async pushRoomChanges(): Promise<void> {
    this.debugLog(`Thermostat Room Priority for ${this.accessory.displayName}
     Current Room: ${JSON.stringify(this.roomPriorityStatus.currentPriority.selectedRooms)},
     Changing Room: [${this.device.inBuiltSensorState!.roomId}]`)
    if (`[${this.device.inBuiltSensorState!.roomId}]` !== `[${this.roomPriorityStatus.currentPriority.selectedRooms}]`) {
      const payload = {
        currentPriority: {
          priorityType: this.device.thermostat?.roompriority?.priorityType,
        },
      } as any

      if (this.device.thermostat?.roompriority?.priorityType === 'PickARoom') {
        payload.currentPriority.selectedRooms = [this.device.inBuiltSensorState!.roomId]
      }

      /**
       * For "LCC-" devices only.
       * "NoHold" will return to schedule.
       * "TemporaryHold" will hold the set temperature until next schedule.
       * "PermanentHold" will hold the setpoint until user requests another change.
       */
      if (this.device.thermostat?.roompriority?.deviceType === 'Thermostat') {
        if (this.device.priorityType === 'FollowMe') {
          this.successLog(
            `Sending request for ${this.accessory.displayName} to Resideo API Priority Type: ${this.device.priorityType}, Built-in Occupancy Sensor(s) Will be used to set Priority Automatically`,
          )
        } else if (this.device.priorityType === 'WholeHouse') {
          this.successLog(`Sending request for ${this.accessory.displayName} to Resideo API Priority Type:` + ` ${this.device.priorityType}`)
        } else if (this.device.priorityType === 'PickARoom') {
          this.successLog(
            `Sending request for ${this.accessory.displayName} to Resideo API Room Priority: ${this.device.inBuiltSensorState!.roomName}, Priority Type: ${this.device.thermostat?.roompriority.priorityType}`,
          )
        }
        // Make the API request
        await this.platform.httpClient.put(`${DeviceURL}/thermostats/${this.device.deviceID}/priority`, payload, {
          params: {
            locationId: this.location.locationID,
          },
        })
        const action = 'pushRoomChanges'
        await this.statusCode(200, action)
        this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} pushRoomChanges: ${JSON.stringify(payload)}`)
      }
    }
  }

  /**
   * Updates the status for each of the HomeKit Characteristics
   */
  async updateHomeKitCharacteristics(): Promise<void> {
    if (this.Thermostat.TemperatureDisplayUnits === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} TemperatureDisplayUnits: ${this.Thermostat.TemperatureDisplayUnits}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits, Number(this.Thermostat.TemperatureDisplayUnits))
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic TemperatureDisplayUnits: ${this.Thermostat.TemperatureDisplayUnits}`)
    }
    if (this.Thermostat.CurrentTemperature === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} CurrentTemperature: ${this.Thermostat.CurrentTemperature}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, this.Thermostat.CurrentTemperature)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CurrentTemperature: ${this.Thermostat.CurrentTemperature}`)
    }
    if (this.Thermostat.TargetTemperature === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} TargetTemperature: ${this.Thermostat.TargetTemperature}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TargetTemperature, this.Thermostat.TargetTemperature)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic TargetTemperature: ${this.Thermostat.TargetTemperature}`)
    }
    if (this.Thermostat.HeatingThresholdTemperature === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} HeatingThresholdTemperature: ${this.Thermostat.HeatingThresholdTemperature}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.HeatingThresholdTemperature, this.Thermostat.HeatingThresholdTemperature)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic HeatingThresholdTemperature: ${this.Thermostat.HeatingThresholdTemperature}`)
    }
    if (this.Thermostat.CoolingThresholdTemperature === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} CoolingThresholdTemperature: ${this.Thermostat.CoolingThresholdTemperature}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CoolingThresholdTemperature, this.Thermostat.CoolingThresholdTemperature)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CoolingThresholdTemperature: ${this.Thermostat.CoolingThresholdTemperature}`)
    }
    if (this.Thermostat.TargetHeatingCoolingState === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState: ${this.Thermostat.TargetHeatingCoolingState}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState, this.Thermostat.TargetHeatingCoolingState)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic TargetHeatingCoolingState: ${this.Thermostat.TargetHeatingCoolingState}`)
    }
    if (this.Thermostat.CurrentHeatingCoolingState === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} CurrentHeatingCoolingState: ${this.Thermostat.CurrentHeatingCoolingState}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CurrentHeatingCoolingState, this.Thermostat.CurrentHeatingCoolingState)
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CurrentHeatingCoolingState: ${this.Thermostat.TargetHeatingCoolingState}`)
    }
    if (!this.device.thermostat?.hide_humidity) {
      if (this.device.indoorHumidity) {
        if (this.HumiditySensor?.CurrentRelativeHumidity === undefined) {
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} CurrentRelativeHumidity: ${this.HumiditySensor?.CurrentRelativeHumidity}`)
        } else {
          this.HumiditySensor.Service.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, this.HumiditySensor.CurrentRelativeHumidity)
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CurrentRelativeHumidity: ${this.HumiditySensor.CurrentRelativeHumidity}`)
        }
      }
    }
    if (!this.device.thermostat?.hide_fan) {
      if (this.device.settings?.fan) {
        if (this.Fan?.TargetFanState === undefined) {
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Fan TargetFanState: ${this.Fan?.TargetFanState}`)
        } else {
          this.Fan.Service.updateCharacteristic(this.hap.Characteristic.TargetFanState, this.Fan.TargetFanState)
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Fan updateCharacteristic TargetFanState: ${this.Fan.TargetFanState}`)
        }
        if (this.Fan?.Active === undefined) {
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Fan Active: ${this.Fan?.Active}`)
        } else {
          this.Fan.Service.updateCharacteristic(this.hap.Characteristic.Active, this.Fan.Active)
          this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Fan updateCharacteristic Active: ${this.Fan.Active}`)
        }
      }
    }
  }

  async apiError(e: any): Promise<void> {
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TargetTemperature, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.HeatingThresholdTemperature, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CoolingThresholdTemperature, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CurrentHeatingCoolingState, e)
    if (!this.device.thermostat?.hide_humidity) {
      if (this.device.indoorHumidity) {
        this.HumiditySensor?.Service.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, e)
      }
    }
    if (!this.device.thermostat?.hide_fan) {
      if (this.device.settings?.fan) {
        this.Fan?.Service.updateCharacteristic(this.hap.Characteristic.TargetFanState, e)
        this.Fan?.Service.updateCharacteristic(this.hap.Characteristic.Active, e)
      }
    }
  }

  async getThermostatConfigSettings(accessory: PlatformAccessory, device: resideoDevice & devicesConfig) {
    if (this.thermostatSetpointStatus === undefined) {
      accessory.context.thermostatSetpointStatus = device.thermostat?.thermostatSetpointStatus
      this.thermostatSetpointStatus = accessory.context.thermostatSetpointStatus
      this.debugLog(`${device.deviceClass} ${accessory.displayName} thermostatSetpointStatus: ${this.thermostatSetpointStatus}`)
    }
  }

  /** Whether only the target temperature of this model goes to Resideo, see pushChanges */
  private get takesOnlyTarget(): boolean {
    return this.device.deviceModel === 'Unknown'
  }

  /** Nothing is sent, so HomeKit must not hear that it is done: a thermostat would say off and go on heating */
  private refuse(what: string): never {
    this.warnLog(`The ${what} of this thermostat model cannot be changed with this plugin, only the target temperature.`)
    throw noResponse(this.hap)
  }

  /**
   * Whether this mode has to go to Resideo. Not when the thermostat has it, as
   * that would end its schedule. "Off" always goes: somebody can have turned the
   * thermostat on since the last status, and then it would go on heating.
   */
  private needsSending(mode: CharacteristicValue): boolean {
    return mode === this.hap.Characteristic.TargetHeatingCoolingState.OFF
      || mode !== HomeKitModes[this.device.changeableValues!.mode]
      // The change which is on its way can be of another mode
      || this.thermostatChanges.busy
  }

  async setTargetHeatingCoolingState(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Set TargetHeatingCoolingState: ${value}`)

    if (this.device.thermostat?.roompriority?.deviceType === 'Thermostat' && this.device.deviceModel === 'T9-T10') {
      this.doRoomUpdate.next()
    }
    if (this.takesOnlyTarget) {
      if (value !== this.Thermostat.TargetHeatingCoolingState) {
        this.refuse('mode')
      }
      return
    }
    if (this.needsSending(value)) {
      await this.request(this.thermostatChanges, { TargetHeatingCoolingState: value })
    } else {
      // A temperature of the same scene goes with this mode
      this.thermostatChanges.addToNext({ TargetHeatingCoolingState: value })
    }
  }

  async setHeatingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Set HeatingThresholdTemperature: ${value}`)
    if (this.takesOnlyTarget) {
      this.refuse('temperature range')
    }
    await this.request(this.thermostatChanges, { HeatingThresholdTemperature: value })
  }

  async setCoolingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Set CoolingThresholdTemperature: ${value}`)
    if (this.takesOnlyTarget) {
      this.refuse('temperature range')
    }
    await this.request(this.thermostatChanges, { CoolingThresholdTemperature: value })
  }

  async setTargetTemperature(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Set TargetTemperature: ${value}`)
    await this.request(this.thermostatChanges, { TargetTemperature: value })
  }

  async setTemperatureDisplayUnits(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Set TemperatureDisplayUnits: ${value}`)
    this.warnLog('Changing the Hardware Display Units from HomeKit is not supported.')

    this.Thermostat.TemperatureDisplayUnits = this.device.units === 'Celsius'
      ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
      : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT

    // change the temp units back to the one the Resideo API said the thermostat was set to
    setTimeout(() => {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits, Number(this.Thermostat.TemperatureDisplayUnits))
    }, 100)
  }

  /**
   * Handle requests to set the "Programmable Switch Output State" characteristic
   */
  handleProgrammableSwitchOutputStateSet(value: CharacteristicValue) {
    this.debugLog('Triggered SET ProgrammableSwitchOutputState:', value)
  }

  /**
   * Pushes the requested changes for Fan to the Resideo API, and shows them once it has them
   */
  private async pushFanChanges(wanted: Partial<FanValues>): Promise<void> {
    let payload = {
      mode: 'Auto', // default to Auto
    }
    if (this.device.settings?.fan && !this.device.thermostat?.hide_fan) {
      const Active = wanted.Active ?? this.Fan?.Active
      const TargetFanState = wanted.TargetFanState ?? this.Fan?.TargetFanState
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} TargetFanState: ${TargetFanState}, Active: ${Active}`)

      const fanModeMapping = this.device.thermostat?.fan_mode_mapping
      const autoMode = fanModeMapping?.auto_mode ?? 'Auto'
      const onMode = fanModeMapping?.on_mode ?? 'On'
      const offMode = fanModeMapping?.off_mode ?? 'Circulate'

      if (
        TargetFanState === this.hap.Characteristic.TargetFanState.AUTO
        && Active === this.hap.Characteristic.Active.INACTIVE
      ) {
        payload = {
          mode: autoMode,
        }
      } else if (
        TargetFanState === this.hap.Characteristic.TargetFanState.AUTO
        && Active === this.hap.Characteristic.Active.ACTIVE
      ) {
        payload = {
          mode: onMode,
        }
      } else if (
        TargetFanState === this.hap.Characteristic.TargetFanState.MANUAL
        && Active === this.hap.Characteristic.Active.ACTIVE
      ) {
        payload = {
          mode: onMode,
        }
      } else if (
        TargetFanState === this.hap.Characteristic.TargetFanState.MANUAL
        && Active === this.hap.Characteristic.Active.INACTIVE
      ) {
        payload = {
          mode: offMode,
        }
      }

      this.successLog(`Sending request for ${this.accessory.displayName} to Resideo API Fan Mode: ${payload.mode}`)
      // Make the API request
      await this.platform.httpClient.post(`${DeviceURL}/thermostats/${this.device.deviceID}/fan`, payload, {
        params: {
          locationId: this.location.locationID,
        },
      })
      this.changesMade += 1
      this.fanStatus = {
        ...this.fanStatus,
        changeableValues: { ...this.fanStatus?.changeableValues, mode: payload.mode },
      }
      this.parseFanMode(payload.mode)
      await this.updateHomeKitCharacteristics()
      const action = 'pushFanChanges'
      await this.statusCode(200, action)

      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} pushChanges: ${JSON.stringify(payload)}`)
    }
  }

  /**
   * Updates the status for each of the HomeKit Characteristics
   */
  async setActive(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Set Active: ${value}`)
    await this.request(this.fanChanges, { Active: value })
  }

  async setTargetFanState(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Set TargetFanState: ${value}`)
    await this.request(this.fanChanges, { TargetFanState: value })
  }
}
