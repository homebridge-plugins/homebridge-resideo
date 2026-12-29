/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * roomsensorthermostats.ts: homebridge-resideo.
 */
import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'

import type { ResideoPlatform } from '../Platform.HAP.js'
import type { accessoryValue, devicesConfig, location, payload, resideoDevice, sensorAccessory, T9groups } from '../settings.js'
import type { CommandQueue } from './matter/command-queue.js'
import type { CurrentMode } from './shared-thermostat.js'
import type { ThermostatValues } from './thermostat-change.js'

// import { request } from 'undici';
import { interval, Subject } from 'rxjs'
import { debounceTime, skipWhile, take, tap } from 'rxjs/operators'

import { DeviceURL } from '../settings.js'
import { HomeKitModes, ResideoModes, toCelsiusWithOverride, toFahrenheit } from '../utils.js'
import { deviceBase } from './device.js'
import { sharedThermostat, withCurrentMode } from './shared-thermostat.js'
import { shownMode, withChange } from './thermostat-change.js'

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */
export class RoomSensorThermostat extends deviceBase {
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

  private HumiditySensor?: {
    Name: CharacteristicValue
    Service: Service
    CurrentRelativeHumidity: CharacteristicValue
  }

  // Others - T9 Only
  roomPriorityStatus: any

  // Thermostat Update
  private readonly thermostatChanges: CommandQueue<ThermostatValues>

  // Room Updates
  roomUpdateInProgress!: boolean
  doRoomUpdate!: Subject<void>

  // Fan Updates
  fanUpdateInProgress!: boolean
  doFanUpdate!: Subject<void>

  constructor(
    readonly platform: ResideoPlatform,
    accessory: PlatformAccessory,
    location: location,
    device: resideoDevice & devicesConfig,
    sensorAccessory: sensorAccessory,
    readonly group: T9groups,
  ) {
    super(platform, accessory, location, device, sensorAccessory, group)

    // this is subject we use to track when we need to POST Room Priority changes to the Resideo API for Room Changes - T9 Only
    this.doRoomUpdate = new Subject()
    this.roomUpdateInProgress = false
    // The mode and temperatures which still have to go to the Resideo API
    this.thermostatChanges = this.commandQueue<ThermostatValues>('pushChanges', wanted => this.pushChanges(wanted), () => {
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
      Name: accessory.context.Thermostat.Name ?? `${accessory.displayName} Thermostat`,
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
      this.debugLog(`${sensorAccessory.accessoryAttribute.type} ${this.device.deviceClass} ${accessory.displayName} minValue: ${minValue}, maxValue: ${maxValue}`)
      if (device.changeableValues!.heatCoolMode === 'Heat') {
        this.debugLog(`${sensorAccessory.accessoryAttribute.type} ${this.device.deviceClass} ${accessory.displayName} mode: ${device.changeableValues!.heatCoolMode}`)
        this.Thermostat.Service
          .getCharacteristic(this.hap.Characteristic.TargetTemperature)
          .setProps({
            minValue,
            maxValue,
            minStep: 0.5,
          })
          .onGet(() => {
            return this.current(this.Thermostat.TargetTemperature)
          })
      } else {
        this.debugLog(`${sensorAccessory.accessoryAttribute.type} ${this.device.deviceClass} ${accessory.displayName} mode: ${device.changeableValues!.heatCoolMode}`)
        this.Thermostat.Service
          .getCharacteristic(this.hap.Characteristic.TargetTemperature)
          .setProps({
            minValue,
            maxValue,
            minStep: 0.5,
          })
          .onGet(() => {
            return this.current(this.Thermostat.TargetTemperature)
          })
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
      this.debugLog(`Thermostat: ${accessory.displayName} Add Humidity Sensor Service`)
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
      this.debugLog(`Thermostat: ${accessory.displayName} Humidity Sensor Service Not Added`)
    }
    this.showListedStatus(() => this.parseStatus())

    // Initial Refresh
    this.refreshStatus()

    // Start an update interval
    this.track(interval(this.deviceRefreshRate * 1000)
      .pipe(skipWhile(() => this.thermostatUpdateInProgress))
      .subscribe(async () => {
        await this.refreshStatus()
        await this.refreshSensorStatus()
      }))

    // Watch for thermostat change events
    // We put in a debounce of 100ms so we don't make duplicate calls
    if (device.thermostat?.roompriority?.deviceType === 'Thermostat') {
      this.doRoomUpdate
        .pipe(
          tap(() => {
            this.roomUpdateInProgress = true
          }),
          debounceTime(this.devicePushRate * 500),
        )
        .subscribe(async () => {
          try {
            await this.refreshRoomPriority()
          } catch (e: any) {
            const action = 'refreshRoomPriority'
            this.resideoAPIError(e, action)
            this.apiError(e)
          }
          try {
            await this.pushRoomChanges()
          } catch (e: any) {
            const action = 'pushRoomChanges'
            this.resideoAPIError(e, action)
            this.apiError(e)
          }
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
   * Parse the device status from the Resideo api
   */
  async parseStatus(): Promise<void> {
    // Parse the device status
    if (this.device.units === 'Fahrenheit') {
      this.Thermostat.TemperatureDisplayUnits = this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT
    }
    if (this.device.units === 'Celsius') {
      this.Thermostat.TemperatureDisplayUnits = this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
    }

    this.parseSensorStatus()

    // Parse the Thermostat status
    if (this.device.changeableValues!.heatSetpoint > 0) {
      this.Thermostat.HeatingThresholdTemperature = toCelsiusWithOverride(this.device.changeableValues!.heatSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
    }

    if (this.device.changeableValues!.coolSetpoint > 0) {
      this.Thermostat.CoolingThresholdTemperature = toCelsiusWithOverride(this.device.changeableValues!.coolSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
    }

    this.Thermostat.TargetHeatingCoolingState = shownMode(this.device)

    /**
     * The CurrentHeatingCoolingState is either 'Heat', 'Cool', or 'Off'
     * CurrentHeatingCoolingState =  OFF = 0, HEAT = 1, COOL = 2
     */
    switch (this.device.operationStatus!.mode) {
      case 'Heat':
        this.Thermostat.CurrentHeatingCoolingState = this.hap.Characteristic.CurrentHeatingCoolingState.HEAT // 1
        break
      case 'Cool':
        this.Thermostat.CurrentHeatingCoolingState = this.hap.Characteristic.CurrentHeatingCoolingState.COOL // 2
        break
      default:
        this.Thermostat.CurrentHeatingCoolingState = this.hap.Characteristic.CurrentHeatingCoolingState.OFF // 0
    }
    this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} CurrentHeatingCoolingState: ${this.Thermostat.CurrentHeatingCoolingState}`)

    // Set the TargetTemperature value based on the current mode
    if (this.Thermostat.TargetHeatingCoolingState === this.hap.Characteristic.TargetHeatingCoolingState.HEAT) {
      if (this.device.changeableValues!.heatSetpoint > 0) {
        this.Thermostat.TargetTemperature = toCelsiusWithOverride(this.device.changeableValues!.heatSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
      }
    } else {
      if (this.device.changeableValues!.coolSetpoint > 0) {
        this.Thermostat.TargetTemperature = toCelsiusWithOverride(this.device.changeableValues!.coolSetpoint, Number(this.Thermostat.TemperatureDisplayUnits), this.platform.config.options?.convertUnits)
      }
    }
  }

  /**
   * Parse the temperature and humidity of the room
   */
  private parseSensorStatus(): void {
    if (this.sensorAccessory) {
      const accessoryValue = this.sensorAccessory.accessoryValue as accessoryValue
        ?? { indoorTemperature: 20, indoorHumidity: 50 }

      this.Thermostat.CurrentTemperature = toCelsiusWithOverride(accessoryValue.indoorTemperature, 1, this.platform.config.options?.convertUnits)
      this.debugLog(`${this.sensorAccessory.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} CurrentTemperature: ${this.Thermostat.CurrentTemperature}`)

      if (!this.device.thermostat?.hide_humidity && accessoryValue.indoorHumidity) {
        if (this.HumiditySensor) {
          this.HumiditySensor!.CurrentRelativeHumidity = accessoryValue.indoorHumidity
          this.debugLog(`${this.sensorAccessory.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} CurrentRelativeHumidity: ${this.HumiditySensor.CurrentRelativeHumidity}`)
        }
      }
    }
  }

  /**
   * Asks the Resideo Home API for the latest device information
   */
  async refreshStatus(attempt = 0): Promise<void> {
    const { changesMade } = this
    try {
      const device: any = (
        await this.platform.httpClient.get(`${DeviceURL}/thermostats/${this.device.deviceID}`, {
          params: {
            locationId: this.location.locationID,
          },
        })
      ).data
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${device.deviceClass} ${this.accessory.displayName} (refreshStatus) device: ${JSON.stringify(device)}`)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${device.deviceClass} ${this.accessory.displayName} Fetched update for: ${this.device.name} from Resideo API: ${JSON.stringify(this.device.changeableValues)}`)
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

  /**
   * Asks the Resideo Home API for the latest temperature and humidity of the room
   */
  async refreshSensorStatus(attempt = 0): Promise<void> {
    try {
      const rooms = await this.platform.getCurrentSensorData(this.location, this.device, this.group)
      const { roomId, accessoryId } = this.sensorAccessory!
      this.sensorAccessory = rooms[roomId]?.[accessoryId] ?? this.sensorAccessory
      // Only the room: the mode and target temperatures can have a change which
      // is still on its way to Resideo
      this.parseSensorStatus()
      await this.updateHomeKitCharacteristics()
      this.statusReceived('refreshSensorStatus')
    } catch (e: any) {
      const action = 'refreshSensorStatus'
      this.retry(action, attempt, next => this.refreshSensorStatus(next), () => this.thermostatUpdateInProgress)
      this.resideoAPIError(e, action)
      this.statusFailed(action, attempt, e)
    }
  }

  async refreshRoomPriority(attempt = 0): Promise<void> {
    try {
      if (this.device.thermostat?.roompriority?.deviceType === 'Thermostat') {
        // Keep the response. It used to be assigned to a local only, so
        // `this.roomPriorityStatus` was never set and pushRoomChanges() threw on
        // it every single time - room priority did not work at all on room sensor
        // thermostats, and the error was reported as a generic push failure.
        this.roomPriorityStatus = (
          await this.platform.httpClient.get(`${DeviceURL}/thermostats/${this.device.deviceID}/priority`, {
            params: {
              locationId: this.location.locationID,
            },
          })
        ).data
        const roomPriorityStatus = this.roomPriorityStatus
        this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} (refreshRoomPriority) roomPriorityStatus: ${JSON.stringify(roomPriorityStatus)}`)
      }
      await this.parseStatus()
      await this.updateHomeKitCharacteristics()
    } catch (e: any) {
      const action = 'refreshRoomPriority'
      this.retry(action, attempt, next => this.refreshRoomPriority(next), () => this.thermostatUpdateInProgress)
      this.resideoAPIError(e, action)
      this.apiError(e)
    }
  }

  /**
   * Pushes the requested changes for Room Priority to the Resideo API
   */
  async pushRoomChanges(attempt = 0): Promise<void> {
    if (!this.roomPriorityStatus?.currentPriority) {
      this.debugLog(`${this.accessory.displayName} has no room priority to compare against, skipping the push`)
      return
    }
    this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} Room Priority,
     Current Room: ${JSON.stringify(this.roomPriorityStatus.currentPriority.selectedRooms)}, Changing Room: [${this.sensorAccessory?.roomId}]`)
    if (`[${this.sensorAccessory?.roomId}]` !== `[${this.roomPriorityStatus.currentPriority.selectedRooms}]`) {
      const payload = {
        currentPriority: {
          priorityType: this.device.thermostat?.roompriority?.priorityType,
        },
      } as any

      if (this.device.thermostat?.roompriority?.priorityType === 'PickARoom') {
        payload.currentPriority.selectedRooms = [this.sensorAccessory?.roomId]
      }

      /**
       * For "LCC-" devices only.
       * "NoHold" will return to schedule.
       * "TemporaryHold" will hold the set temperature until "nextPeriodTime".
       * "PermanentHold" will hold the setpoint until user requests another change.
       */
      if (this.device.thermostat?.roompriority?.deviceType === 'Thermostat') {
        if (this.device.thermostat?.roompriority.priorityType === 'FollowMe') {
          this.successLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} sent request to Resideo API, Priority Type: ${this.device.thermostat?.roompriority.priorityType} Built-in Occupancy Sensor(s) Will be used to set Priority Automatically.`)
        } else if (this.device.thermostat?.roompriority.priorityType === 'WholeHouse') {
          this.successLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} sent request to Resideo API, Priority Type: ${this.device.thermostat?.roompriority.priorityType}`)
        } else if (this.device.thermostat?.roompriority.priorityType === 'PickARoom') {
          this.successLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} sent request to Resideo API, Room Priority: ${this.sensorAccessory?.accessoryAttribute.name}, Priority Type: ${this.device.thermostat?.roompriority.priorityType}`)
        }

        // Make the API request
        try {
          await this.platform.httpClient.put(`${DeviceURL}/thermostats/${this.device.deviceID}/priority`, payload, {
            params: {
              locationId: this.location.locationID,
            },
          })
          this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} pushRoomChanges: ${JSON.stringify(payload)}`)
        } catch (e: any) {
          const action = 'pushRoomChanges'
          this.retry(action, attempt, next => this.pushRoomChanges(next), () => this.thermostatUpdateInProgress)
          this.resideoAPIError(e, action)
          this.apiError(e)
        }
      }
      // Refresh the status from the API
      await this.refreshSensorStatus()
    }
  }

  /**
   * Pushes the requested changes to the Resideo API, with the mode the thermostat has now
   */
  private async pushChanges(wanted: Partial<ThermostatValues>): Promise<void> {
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
    const payload = {
      mode: await this.ResideoMode(wanted.TargetHeatingCoolingState),
      thermostatSetpointStatus: this.device.thermostat?.thermostatSetpointStatus,
      autoChangeoverActive: this.device.changeableValues!.autoChangeoverActive,
    } as payload

    // Set the heat and cool set point value based on the selected mode
    switch (next.TargetHeatingCoolingState) {
      case this.hap.Characteristic.TargetHeatingCoolingState.HEAT:
        payload.heatSetpoint = toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        payload.coolSetpoint = toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState (HEAT): ${next.TargetHeatingCoolingState}, TargetTemperature: ${toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} heatSetpoint, CoolingThresholdTemperature: ${toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} coolSetpoint`)
        break
      case this.hap.Characteristic.TargetHeatingCoolingState.COOL:
        payload.coolSetpoint = toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        payload.heatSetpoint = toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState (COOL): ${next.TargetHeatingCoolingState}, TargetTemperature: ${toFahrenheit(Number(next.TargetTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} coolSetpoint, CoolingThresholdTemperature: ${toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} heatSetpoint`)
        break
      case this.hap.Characteristic.TargetHeatingCoolingState.AUTO:
        payload.coolSetpoint = toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        payload.heatSetpoint = toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState (AUTO): ${next.TargetHeatingCoolingState}, CoolingThresholdTemperature: ${toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} coolSetpoint, HeatingThresholdTemperature: ${toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} heatSetpoint`)
        break
      default:
        payload.coolSetpoint = toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        payload.heatSetpoint = toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))
        this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState (OFF): ${next.TargetHeatingCoolingState}, CoolingThresholdTemperature: ${toFahrenheit(Number(next.CoolingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} coolSetpoint, HeatingThresholdTemperature: ${toFahrenheit(Number(next.HeatingThresholdTemperature), Number(this.Thermostat.TemperatureDisplayUnits))} heatSetpoint`)
    }
    this.successLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} set request (${JSON.stringify(payload)}) to Resideo API.`)

    // Make the API request
    await this.platform.httpClient.post(`${DeviceURL}/thermostats/${this.device.deviceID}`, payload, {
      params: {
        locationId: this.location.locationID,
      },
    })
    this.changesMade += 1
    this.keepChanges(next, payload)
    this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} pushChanges: ${JSON.stringify(payload)}`)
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

  /**
   * Updates the status for each of the HomeKit Characteristics
   */
  async updateHomeKitCharacteristics(): Promise<void> {
    if (this.Thermostat.TemperatureDisplayUnits === undefined) {
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} TemperatureDisplayUnits: ${this.Thermostat.TemperatureDisplayUnits}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits, this.Thermostat.TemperatureDisplayUnits)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic TemperatureDisplayUnits: ${this.Thermostat.TemperatureDisplayUnits}`)
    }
    if (this.Thermostat.CurrentTemperature === undefined) {
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} CurrentTemperature: ${this.Thermostat.CurrentTemperature}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, this.Thermostat.CurrentTemperature)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CurrentTemperature: ${this.Thermostat.CurrentTemperature}`)
    }
    if (this.HumiditySensor?.CurrentRelativeHumidity === undefined) {
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} CurrentRelativeHumidity: ${this.HumiditySensor?.CurrentRelativeHumidity}`)
    } else {
      this.HumiditySensor.Service.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, this.HumiditySensor.CurrentRelativeHumidity)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CurrentRelativeHumidity: ${this.HumiditySensor.CurrentRelativeHumidity}`)
    }
    if (this.Thermostat.TargetTemperature === undefined) {
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} TargetTemperature: ${this.Thermostat.TargetTemperature}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TargetTemperature, this.Thermostat.TargetTemperature)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic TargetTemperature: ${this.Thermostat.TargetTemperature}`)
    }
    if (this.Thermostat.HeatingThresholdTemperature === undefined) {
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} HeatingThresholdTemperature: ${this.Thermostat.HeatingThresholdTemperature}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.HeatingThresholdTemperature, this.Thermostat.HeatingThresholdTemperature)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic HeatingThresholdTemperature: ${this.Thermostat.HeatingThresholdTemperature}`)
    }
    if (this.Thermostat.CoolingThresholdTemperature === undefined) {
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} CoolingThresholdTemperature: ${this.Thermostat.CoolingThresholdTemperature}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CoolingThresholdTemperature, this.Thermostat.CoolingThresholdTemperature)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CoolingThresholdTemperature: ${this.Thermostat.CoolingThresholdTemperature}`)
    }
    if (this.Thermostat.TargetHeatingCoolingState === undefined) {
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} TargetHeatingCoolingState: ${this.Thermostat.TargetHeatingCoolingState}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState, this.Thermostat.TargetHeatingCoolingState)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic TargetHeatingCoolingState: ${this.Thermostat.TargetHeatingCoolingState}`)
    }
    if (this.Thermostat.CurrentHeatingCoolingState === undefined) {
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} CurrentHeatingCoolingState: ${this.Thermostat.CurrentHeatingCoolingState}`)
    } else {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CurrentHeatingCoolingState, this.Thermostat.CurrentHeatingCoolingState)
      this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic CurrentHeatingCoolingState: ${this.Thermostat.TargetHeatingCoolingState}`)
    }
  }

  async apiError(e: any): Promise<void> {
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, e)
    this.HumiditySensor?.Service.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TargetTemperature, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.HeatingThresholdTemperature, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CoolingThresholdTemperature, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState, e)
    this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.CurrentHeatingCoolingState, e)
    // throw new this.api.hap.HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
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
    this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} Set TargetHeatingCoolingState: ${value}`)

    if (value !== HomeKitModes[this.device.changeableValues!.mode]) {
      this.doRoomUpdate.next()
    }
    if (this.needsSending(value)) {
      await this.request(this.thermostatChanges, { TargetHeatingCoolingState: value })
    } else {
      // A temperature of the same scene goes with this mode
      this.thermostatChanges.addToNext({ TargetHeatingCoolingState: value })
    }
  }

  async setHeatingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} Set HeatingThresholdTemperature: ${value}`)
    await this.request(this.thermostatChanges, { HeatingThresholdTemperature: value })
  }

  async setCoolingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} Set CoolingThresholdTemperature: ${value}`)
    await this.request(this.thermostatChanges, { CoolingThresholdTemperature: value })
  }

  async setTargetTemperature(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} Set TargetTemperature: ${value}`)
    await this.request(this.thermostatChanges, { TargetTemperature: value })
  }

  async setTemperatureDisplayUnits(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.sensorAccessory?.accessoryAttribute.type} ${this.device.deviceClass} ${this.accessory.displayName} Set TemperatureDisplayUnits: ${value}`)
    this.warnLog('Changing the Hardware Display Units from HomeKit is not supported.')

    this.Thermostat.TemperatureDisplayUnits = this.device.units === 'Celsius'
      ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
      : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT

    // change the temp units back to the one the Resideo API said the thermostat was set to
    setTimeout(() => {
      this.Thermostat.Service.updateCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits, this.Thermostat.TemperatureDisplayUnits)
    }, 100)
  }
}
