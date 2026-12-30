/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * thermostat.ts: homebridge-resideo.
 */
import type { MatterAccessoryPart } from 'homebridge'

import type { ResideoPlatform } from '../../Platform.HAP.js'
import type { fanStatus, location, ResideoFanMode, roomPriorityStatus, sensorAccessory, T9groups } from '../../settings.js'
import type { CurrentMode } from '../shared-thermostat.js'
import type { ClusterStates, Device, MatterDeviceOptions, Part } from './device.js'
import type { ThermostatChange } from './thermostat-values.js'

import { DeviceURL } from '../../settings.js'
import { toMatterTemperature } from '../../utils.js'
import { sharedThermostat, withCurrentMode } from '../shared-thermostat.js'
import { MatterDevice, reason } from './device.js'
import { thermostatFeatures, thermostatLimits, thermostatPayload, thermostatSetpoints } from './thermostat-values.js'

/** Matter's numbers for the modes of a thermostat */
const SystemMode = {
  Off: 0,
  Auto: 1,
  Cool: 3,
  Heat: 4,
} as const

/** What Resideo calls each mode a controller can ask for */
const RESIDEO_MODES: Record<number, string> = {
  0: 'Off',
  1: 'Auto',
  3: 'Cool',
  4: 'Heat',
  5: 'EmergencyHeat',
}

/** Matter's numbers for the modes of a fan */
const FanMode = {
  Off: 0,
  High: 3,
  Auto: 5,
  Smart: 6,
} as const

/** A T9 or T10 room sensor, for a thermostat shown in its room */
export interface Room {
  sensor: sensorAccessory
  group: T9groups
}

export class MatterThermostat extends MatterDevice {
  private readonly features: ReturnType<typeof thermostatFeatures>
  private readonly limits: ReturnType<typeof thermostatLimits>
  private readonly thermostatCommands = this.commandQueue<ThermostatChange>(change => this.sendThermostatChange(change))
  private readonly fanCommands = this.commandQueue<{ mode: ResideoFanMode }>(change => this.sendFanChange(change.mode!))
  private fan?: { mode: string, running?: boolean }

  constructor(
    platform: ResideoPlatform,
    location: location,
    device: Device,
    options: MatterDeviceOptions,
    private readonly room?: Room,
  ) {
    super(platform, location, device, options)
    this.features = thermostatFeatures(device)
    this.limits = thermostatLimits(device, this.features.auto, this.convertUnits)
    // The fan belongs to the thermostat, not to each of its rooms
    if (device.settings?.fan && !device.thermostat?.hide_fan && !room) {
      this.fan = {
        mode: device.settings.fan.changeableValues?.mode ?? 'Auto',
        running: device.settings.fan.fanRunning,
      }
    }
  }

  protected parts(): Part[] {
    const { deviceTypes } = this.matter
    return [
      this.thermostatPart(),
      ...(this.fan
        ? [
            {
              id: 'fan',
              displayName: 'Fan',
              deviceType: deviceTypes.Fan,
              fixed: {
                fanControl: { fanModeSequence: 4 },
              }, // off, high and auto
              handlers: this.fanHandlers(),
            },
          ]
        : []),
      ...(this.humidity && !this.device.thermostat?.hide_humidity
        ? [
            { id: 'humidity', displayName: 'Humidity', deviceType: deviceTypes.HumiditySensor },
          ]
        : []),
    ]
  }

  protected states(): Record<string, ClusterStates> {
    const { heat, cool, auto } = this.features
    const setpoints = thermostatSetpoints(this.device, this.limits, auto, this.convertUnits)
    const operation = this.device.operationStatus?.mode
    // Homebridge has no type for this one, but Matter does
    const running = {
      thermostatRunningState: { heat: operation === 'Heat', cool: operation === 'Cool' },
    }
    return {
      thermostat: {
        thermostat: {
          ...running,
          externalMeasuredIndoorTemperature: this.temperature,
          systemMode: this.systemMode,
          ...(heat
            ? { occupiedHeatingSetpoint: setpoints.heat }
            : {}),
          ...(cool
            ? { occupiedCoolingSetpoint: setpoints.cool }
            : {}),
        },
      },
      fan: {
        fanControl: this.fanState(),
      },
      humidity: {
        relativeHumidityMeasurement: {
          measuredValue: this.humidity === undefined
            ? null
            : Math.round(this.humidity * 100),
        },
      },
    }
  }

  protected async fetchStatus(): Promise<void> {
    const params = { locationId: this.location.locationID }
    const url = `${DeviceURL}/thermostats/${this.device.deviceID}`
    const { data } = await this.platform.httpClient.get<Device>(url, { params })
    // Keep this device's own settings from the config, like the fan mode mapping
    this.device = {
      ...this.device,
      ...data,
    }
    if (this.fan) {
      const { data: fan } = await this.platform.httpClient.get<fanStatus & { fanRunning?: boolean }>(`${url}/fan`, { params })
      this.fan = { mode: fan.changeableValues.mode, running: fan.fanRunning }
    }
    if (this.room) {
      const { sensor, group } = this.room
      const rooms = await this.platform.getCurrentSensorData(this.location, this.device, group)
      this.room.sensor = rooms[sensor.roomId]?.[sensor.accessoryId] ?? sensor
    }
  }

  private get convertUnits() {
    return this.platform.config.options?.convertUnits
  }

  /** Resideo gives the room temperature in Fahrenheit, whatever the thermostat shows */
  private get temperature(): number | null {
    const temperature = this.room
      ? this.room.sensor.accessoryValue?.indoorTemperature
      : this.device.indoorTemperature
    return typeof temperature === 'number'
      ? toMatterTemperature(temperature, 1, this.convertUnits)
      : null
  }

  private get humidity(): number | undefined {
    return (this.room
      ? this.room.sensor.accessoryValue?.indoorHumidity
      : this.device.indoorHumidity) || undefined
  }

  private get systemMode(): number {
    const { mode, heatCoolMode } = this.device.changeableValues ?? {}
    if (mode === 'EmergencyHeat') {
      return SystemMode.Heat
    }
    // Matter has no auto mode on this thermostat, so show what it is doing
    if (mode === 'Auto' && !this.features.auto) {
      return (this.device.operationStatus?.mode === 'Cool' || heatCoolMode === 'Cool') && this.features.cool
        ? SystemMode.Cool
        : this.features.heat ? SystemMode.Heat : SystemMode.Cool
    }
    if (mode && mode in SystemMode) {
      return SystemMode[mode as keyof typeof SystemMode]
    }
    // Not a mode Matter has, so show what it is doing. Never off while it heats.
    if (this.device.operationStatus?.mode === 'Heat' && this.features.heat) {
      return SystemMode.Heat
    }
    return this.device.operationStatus?.mode === 'Cool' && this.features.cool
      ? SystemMode.Cool
      : SystemMode.Off
  }

  private thermostatPart(): Part {
    const { deviceTypes, deviceRequirements } = this.matter
    const { heat, cool, auto } = this.features
    const { minHeat, maxHeat, minCool, maxCool, deadBand } = this.limits
    return {
      id: 'thermostat',
      displayName: this.displayName,
      // Homebridge adds an auto mode to every thermostat that heats and cools
      deviceType: heat && cool && !auto
        ? deviceTypes.Thermostat.with(deviceRequirements.Thermostat.ThermostatServer.with('Heating', 'Cooling'))
        : deviceTypes.Thermostat,
      fixed: {
        thermostat: {
          controlSequenceOfOperation: heat && cool
            ? 4
            : heat ? 2 : 0,
          ...(heat
            ? {
                absMinHeatSetpointLimit: minHeat,
                absMaxHeatSetpointLimit: maxHeat,
                minHeatSetpointLimit: minHeat,
                maxHeatSetpointLimit: maxHeat,
              }
            : {}),
          ...(cool
            ? {
                absMinCoolSetpointLimit: minCool,
                absMaxCoolSetpointLimit: maxCool,
                minCoolSetpointLimit: minCool,
                maxCoolSetpointLimit: maxCool,
              }
            : {}),
          ...(auto
            ? { minSetpointDeadBand: deadBand }
            : {}),
        },
      },
      handlers: {
        thermostat: {
          systemModeChange: async ({ systemMode }) => {
            await this.thermostatCommands.request({
              mode: this.resideoMode(systemMode),
            })
          },
          ...(heat
            ? {
                occupiedHeatingSetpointChange: async ({ occupiedHeatingSetpoint }: { occupiedHeatingSetpoint: number }) => {
                  await this.thermostatCommands.request({ heat: occupiedHeatingSetpoint })
                },
              }
            : {}),
          ...(cool
            ? {
                occupiedCoolingSetpointChange: async ({ occupiedCoolingSetpoint }: { occupiedCoolingSetpoint: number }) => {
                  await this.thermostatCommands.request({ cool: occupiedCoolingSetpoint })
                },
              }
            : {}),
        },
      },
    }
  }

  /** The mode for Resideo. Throws for one this thermostat does not have, so the old one comes back. */
  private resideoMode(systemMode: number): string {
    const mode = RESIDEO_MODES[systemMode]
    const { allowedModes } = this.device
    const allowed = !allowedModes?.length || allowedModes.includes(mode) || (mode === 'Auto' && this.features.auto)
    if (!mode || !allowed) {
      this.logWarn(`this thermostat has no ${mode ?? `mode ${systemMode}`} mode`)
      throw new Error(`Unsupported mode: ${mode ?? systemMode}`)
    }
    // The request for this model has no mode in it, see thermostatPayload
    if (this.device.deviceModel === 'Unknown' && mode !== this.device.changeableValues?.mode) {
      this.logWarn('the mode of this thermostat model cannot be changed with this plugin')
      throw new Error('The mode of this thermostat model cannot be changed')
    }
    return mode
  }

  private async sendThermostatChange(change: Partial<ThermostatChange>): Promise<void> {
    if (change.mode) {
      await this.setRoomPriority()
    }
    // The request for this model has no mode in it, see thermostatPayload
    if (this.device.deviceModel === 'Unknown') {
      await this.postThermostatChange(change)
      return
    }
    await sharedThermostat(this.platform, this.device.deviceID).change(change.mode, async () => {
      const { data } = await this.platform.httpClient.get<Device>(`${DeviceURL}/thermostats/${this.device.deviceID}`, {
        params: { locationId: this.location.locationID },
      })
      return data
    }, current => this.postThermostatChange(change, current))
  }

  private async postThermostatChange(change: Partial<ThermostatChange>, current?: CurrentMode): Promise<void> {
    if (current) {
      this.device = withCurrentMode(this.device, current)
    }
    const payload = thermostatPayload(this.device, change, this.convertUnits)
    this.logInfo(`sending ${JSON.stringify(payload)} to Resideo`)
    await this.platform.httpClient.post(`${DeviceURL}/thermostats/${this.device.deviceID}`, payload, {
      params: { locationId: this.location.locationID },
    })
    // What Resideo now has, until it is asked again
    const { changeableValues } = this.device
    this.device = {
      ...this.device,
      changeableValues: {
        ...changeableValues!,
        mode: change.mode ?? changeableValues!.mode,
        heatSetpoint: payload.heatSetpoint ?? changeableValues!.heatSetpoint,
        coolSetpoint: payload.coolSetpoint ?? changeableValues!.coolSetpoint,
      },
    }
  }

  /** Make this the room the thermostat follows, when that is how the rooms are set up */
  private async setRoomPriority(): Promise<void> {
    const { deviceType, priorityType } = this.device.thermostat?.roompriority as { deviceType?: string, priorityType?: string } | undefined ?? {}
    const roomId = this.room?.sensor.roomId ?? this.device.inBuiltSensorState?.roomId
    if (deviceType !== 'Thermostat' || !priorityType || !this.device.deviceModel?.startsWith('T9') || roomId === undefined) {
      return
    }
    const url = `${DeviceURL}/thermostats/${this.device.deviceID}/priority`
    const params = { locationId: this.location.locationID }
    try {
      const { data } = await this.platform.httpClient.get<roomPriorityStatus>(url, { params })
      const picksRoom = priorityType === 'PickARoom'
      const isSet = data.currentPriority?.priorityType === priorityType
        && (!picksRoom || String(data.currentPriority.selectedRooms) === String([roomId]))
      if (isSet) {
        return
      }
      const currentPriority = {
        priorityType,
        ...(picksRoom
          ? {
              selectedRooms: [roomId],
            }
          : {}),
      }
      this.logInfo(`sending room priority ${JSON.stringify(currentPriority)} to Resideo`)
      await this.platform.httpClient.put(url, { currentPriority }, { params })
    } catch (error) {
      // The thermostat can still be controlled, so carry on with the change itself
      this.logError(`could not set the room priority: ${reason(error)}`)
    }
  }

  private fanState(): { fanMode: number, percentSetting: number | null, percentCurrent: number } {
    switch (this.fan?.mode) {
      case 'On':
        return { fanMode: FanMode.High, percentSetting: 100, percentCurrent: 100 }
      case 'Auto':
        return {
          fanMode: FanMode.Auto,
          percentSetting: null,
          percentCurrent: this.fan.running ? 100 : 0,
        }
      default:
        // Circulate, which is what turning the fan off sends
        return { fanMode: FanMode.Off, percentSetting: 0, percentCurrent: 0 }
    }
  }

  private fanHandlers(): MatterAccessoryPart['handlers'] {
    const { auto_mode = 'Auto', on_mode = 'On', off_mode = 'Circulate' } = this.device.thermostat?.fan_mode_mapping ?? {}
    return {
      fanControl: {
        fanModeChange: async ({ fanMode }) => {
          let mode: ResideoFanMode = on_mode
          if (fanMode === FanMode.Off) {
            mode = off_mode
          } else if (fanMode === FanMode.Auto || fanMode === FanMode.Smart) {
            mode = auto_mode
          }
          await this.fanCommands.request({ mode })
        },
        percentSettingChange: async ({ percentSetting }) => {
          // Matter clears the speed when the fan goes to auto, which is not a command
          if (percentSetting === null) {
            return
          }
          await this.fanCommands.request({
            mode: percentSetting > 0
              ? on_mode
              : off_mode,
          })
        },
      },
    }
  }

  private async sendFanChange(mode: ResideoFanMode): Promise<void> {
    this.logInfo(`sending fan mode ${mode} to Resideo`)
    await this.platform.httpClient.post(`${DeviceURL}/thermostats/${this.device.deviceID}/fan`, { mode }, {
      params: { locationId: this.location.locationID },
    })
    this.fan = { ...this.fan, mode }
  }
}
