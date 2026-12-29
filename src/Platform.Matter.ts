/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * Platform.Matter.ts: homebridge-resideo.
 */
import type { API, Logging } from 'homebridge'

import type { MatterDevice } from './devices/matter/device.js'
import type { devicesConfig, location, resideoDevice, ResideoPlatformConfig, sensorAccessory, T9groups } from './settings.js'

import { reason } from './devices/matter/device.js'
import { MatterLeakSensor } from './devices/matter/leaksensor.js'
import { MatterRoomSensor } from './devices/matter/roomsensor.js'
import { MatterThermostat } from './devices/matter/thermostat.js'
import { MatterValve } from './devices/matter/valve.js'
import { ResideoPlatform } from './Platform.HAP.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'

interface ShowOptions {
  name: string
  /** What the UUID of the Matter accessory is made from */
  key: string
  /** What the UUID of the HomeKit accessory is made from, when it is different */
  homeKitKey?: string
  /** Whether the settings say to show it */
  shown: boolean
  build: () => MatterDevice | Promise<MatterDevice>
  /** Shows the device in HomeKit, for when Matter does not take it */
  useHomeKit: () => Promise<void>
}

/**
 * Finds the devices as the HomeKit platform does, and shows them with Matter.
 *
 * A device only leaves HomeKit once Homebridge has its Matter accessory, and
 * stays in HomeKit when Matter refuses it, so it is never lost.
 */
export class ResideoMatterPlatform extends ResideoPlatform {
  public readonly matterDevices = new Map<string, MatterDevice>()
  private registering: Promise<unknown> = Promise.resolve()

  constructor(log: Logging, config: ResideoPlatformConfig, api: API) {
    super(log, config, api)
    api.on('shutdown', () => {
      this.matterDevices.forEach(device => device.stop())
    })
  }

  /**
   * Say that a restored accessory cannot be reached until its device is found.
   * Homebridge shows it with the values of the last run, so a leak detector would
   * keep saying there is no leak for as long as Resideo cannot be reached.
   */
  protected override async holdRestoredMatterAccessories(): Promise<void> {
    await Promise.all([
      ...this.matterAccessories.values(),
    ].map(async ({ UUID, displayName }) => {
      try {
        await this.api.matter!.updateAccessoryState(UUID, 'bridgedDeviceBasicInformation', { reachable: false })
      } catch (error) {
        this.debugErrorLog(`Could not show ${displayName} as not reachable: ${reason(error)}`)
      }
    }))
  }

  /** The cached Matter accessories are in use here, so they are not left over */
  protected override async removeLeftoverMatterAccessories(): Promise<void> {}

  protected override async createThermostat(location: location, device: resideoDevice & devicesConfig): Promise<void> {
    const key = `${device.deviceID}-${device.deviceClass}`
    await this.show({
      name: device.userDefinedDeviceName,
      key,
      shown: await this.registerDevice(device),
      build: async () => new MatterThermostat(this, location, device, {
        ...await this.describe(device, key),
        model: device.deviceModel,
        firmware: await this.thermostatFirmware(location, device),
      }),
      useHomeKit: () => super.createThermostat(location, device),
    })
  }

  protected override async createLeak(location: location, device: resideoDevice & devicesConfig): Promise<void> {
    const key = `${device.deviceID}-${device.deviceClass}`
    await this.show({
      name: device.userDefinedDeviceName,
      key,
      shown: await this.registerDevice(device),
      build: async () => new MatterLeakSensor(this, location, device, await this.describe(device, key)),
      useHomeKit: () => super.createLeak(location, device),
    })
  }

  protected override async createValve(location: location, device: resideoDevice & devicesConfig): Promise<void> {
    const key = `${device.deviceID}-${device.deviceClass}`
    await this.show({
      name: device.userDefinedDeviceName,
      key,
      shown: await this.registerDevice(device),
      build: async () => new MatterValve(this, location, device, await this.describe(device, key)),
      useHomeKit: () => super.createValve(location, device),
    })
  }

  protected override async createRoomSensors(location: location, device: resideoDevice & devicesConfig, group: T9groups, sensor: sensorAccessory): Promise<void> {
    const { type, serialNumber, name } = sensor.accessoryAttribute
    const key = `${type}-${serialNumber}-RoomSensor`
    await this.show({
      name,
      key,
      shown: await this.registerDevice(device) && !device.thermostat?.roomsensor?.hide_roomsensor,
      build: async () => new MatterRoomSensor(this, location, device, {
        ...await this.describeRoom(sensor, key),
        own: device.thermostat?.roomsensor,
      }, { sensor, group }),
      useHomeKit: () => super.createRoomSensors(location, device, group, sensor),
    })
  }

  protected override async createRoomSensorThermostat(location: location, device: resideoDevice & devicesConfig, group: T9groups, sensor: sensorAccessory): Promise<void> {
    const { type, serialNumber, name } = sensor.accessoryAttribute
    const key = `${type}-${serialNumber}-RoomSensorThermostat`
    await this.show({
      name: `${name} Thermostat`,
      key,
      // One from an older version can still have another key
      homeKitKey: this.roomThermostatKey(device, sensor),
      shown: await this.registerDevice(device) && device.thermostat?.roompriority?.deviceType === 'Thermostat',
      build: async () => new MatterThermostat(this, location, device, {
        ...await this.describeRoom(sensor, key, ' Thermostat'),
        own: device.thermostat?.roompriority,
      }, { sensor, group }),
      useHomeKit: () => super.createRoomSensorThermostat(location, device, group, sensor),
    })
  }

  private async show(options: ShowOptions): Promise<void> {
    // One at a time: the platform does not wait for one device before the next
    const task = this.registering.then(() => this.showNow(options))
    this.registering = task.catch(() => {})
    await task
  }

  private async showNow({ name, key, homeKitKey = key, shown, build, useHomeKit }: ShowOptions): Promise<void> {
    const uuid = this.api.matter!.uuid.generate(key)
    const homeKitUuid = this.api.hap.uuid.generate(homeKitKey)
    try {
      const device = shown
        ? await build()
        : undefined
      if (!device || device.isEmpty) {
        this.debugLog(`${name} is hidden in the settings`)
        await this.removeMatterAccessory(uuid)
        this.removeHomeKitAccessory(homeKitUuid)
        return
      }
      this.infoLog(`${this.matterAccessories.has(uuid)
        ? 'Restoring'
        : 'Adding'} Matter accessory: ${device.displayName}`)
      await this.api.matter!.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
        device.toAccessory(),
      ])
      if (!await device.isRegistered()) {
        throw new Error('Homebridge did not add it')
      }
      this.matterDevices.set(uuid, device)
      this.removeHomeKitAccessory(homeKitUuid)
      await device.start()
    } catch (error) {
      this.errorLog(`${name} could not be shown with Matter, so it uses HomeKit instead: ${reason(error)}`)
      await this.removeMatterAccessory(uuid)
      await useHomeKit()
    }
  }

  private async removeMatterAccessory(uuid: string): Promise<void> {
    const cached = this.matterAccessories.get(uuid)
    if (!cached) {
      return
    }
    this.matterAccessories.delete(uuid)
    try {
      await this.api.matter!.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [cached])
    } catch (error) {
      this.debugErrorLog(`Could not remove Matter accessory ${cached.displayName}: ${reason(error)}`)
    }
  }

  private removeHomeKitAccessory(uuid: string): void {
    const index = this.accessories.findIndex(accessory => accessory.UUID === uuid)
    if (index !== -1) {
      this.unregisterPlatformAccessories(this.accessories[index])
      this.accessories.splice(index, 1)
    }
  }

  private async describe(device: resideoDevice & devicesConfig, key: string) {
    const [name, setting] = device.configDeviceName
      ? [device.configDeviceName, 'configDeviceName']
      : [device.userDefinedDeviceName, 'userDefinedDeviceName']
    if (device.external) {
      this.debugWarnLog(`${name} is set as an external accessory, which Homebridge does not have for Matter`)
    }
    return {
      key,
      displayName: await this.validateAndCleanDisplayName(name, setting, name) || device.deviceClass,
      serialNumber: String(device.deviceID),
      model: device.deviceClass,
      firmware: device.firmwareVersion,
    }
  }

  private async describeRoom(sensor: sensorAccessory, key: string, suffix = '') {
    const { name, serialNumber, model, softwareRevision } = sensor.accessoryAttribute
    const cleaned = await this.validateAndCleanDisplayName(name, 'accessoryAttributeName', name) || 'Room Sensor'
    return {
      key,
      // Shorten the room and not the word after it, or both accessories get the same name
      displayName: `${cleaned.slice(0, 32 - suffix.length).trim()}${suffix}`,
      serialNumber: String(serialNumber),
      model: String(model),
      firmware: softwareRevision,
    }
  }

  private async thermostatFirmware(location: location, device: resideoDevice & devicesConfig): Promise<string | undefined> {
    try {
      return await this.getSoftwareRevision(location, device) ?? device.firmwareVersion ?? device.thermostatVersion
    } catch (error) {
      this.debugErrorLog(`Could not get the firmware version of ${device.userDefinedDeviceName}: ${reason(error)}`)
      return device.firmwareVersion ?? device.thermostatVersion
    }
  }
}
