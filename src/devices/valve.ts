import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'

import type { ResideoPlatform } from '../Platform.HAP.js'
import type { devicesConfig, location, payload, resideoDevice } from '../settings.js'

import { interval, Subscription } from 'rxjs'
import { skipWhile, take } from 'rxjs/operators'

import { noResponse } from '../no-response.js'
import { DeviceURL } from '../settings.js'
import { isValveOpen } from '../utils.js'
import { deviceBase } from './device.js'
import { CommandQueue } from './matter/command-queue.js'

export class Valve extends deviceBase {
  private Valve: {
    Name: CharacteristicValue
    Service: Service
    /** Both are undefined when Resideo does not say whether the valve is open */
    Active?: CharacteristicValue
    InUse?: CharacteristicValue
    ValveType: CharacteristicValue
  }

  valveType!: number
  private readonly changes: CommandQueue<{ active: CharacteristicValue }>

  constructor(
    readonly platform: ResideoPlatform,
    accessory: PlatformAccessory,
    location: location,
    device: resideoDevice & devicesConfig,
  ) {
    super(platform, accessory, location, device)

    this.getValveConfigSettings(accessory, device)

    this.changes = new CommandQueue(this.devicePushRate * 1000, change => this.pushChanges(change.active!))
    this.track(new Subscription(() => this.changes.stop()))

    accessory.context.Valve = accessory.context.Valve ?? {}
    this.Valve = {
      Name: accessory.context.Valve.Name ?? accessory.displayName,
      Service: accessory.getService(this.hap.Service.Valve) ?? accessory.addService(this.hap.Service.Valve) as Service,
      ValveType: accessory.context.ValveType ?? this.hap.Characteristic.ValveType.GENERIC_VALVE,
    }
    accessory.context.Valve = this.Valve as object

    this.Valve.Service
      .setCharacteristic(this.hap.Characteristic.Name, this.Valve.Name)
      .setCharacteristic(this.hap.Characteristic.ValveType, this.valveType)
      .getCharacteristic(this.hap.Characteristic.Active)
      .onGet(() => this.current(this.Valve.Active))
      .onSet(this.setActive.bind(this))

    this.Valve.Service
      .getCharacteristic(this.hap.Characteristic.InUse)
      .onGet(() => this.current(this.Valve.InUse))

    this.showListedStatus(() => this.parseStatus(device))

    this.refreshStatus()

    this.track(interval(this.deviceRefreshRate * 1000)
      .pipe(skipWhile(() => this.changes.busy))
      .subscribe(async () => {
        await this.refreshStatus()
      }))
  }

  async parseStatus(device: resideoDevice & devicesConfig): Promise<void> {
    // Active is the valve's own open/closed state, which is what setActive
    // pushes back to the API. Reading it from isAlive (the device's online
    // status) reported every reachable valve as open and snapped the control
    // back after closing it (#785).
    const isOpen = isValveOpen(device.actuatorValve.valveStatus)
    if (isOpen === undefined) {
      this.Valve.Active = undefined
      this.Valve.InUse = undefined
      return
    }
    this.Valve.Active = isOpen ? this.hap.Characteristic.Active.ACTIVE : this.hap.Characteristic.Active.INACTIVE
    this.accessory.context.Active = this.Valve.Active

    this.Valve.InUse = isOpen ? this.hap.Characteristic.InUse.IN_USE : this.hap.Characteristic.InUse.NOT_IN_USE
    if (this.Valve.InUse !== this.accessory.context.InUse) {
      this.successLog(`${this.device.deviceClass} ${this.accessory.displayName} (refreshStatus) device: ${JSON.stringify(device)}`)
      this.accessory.context.InUse = this.Valve.InUse
    }
  }

  async refreshStatus(attempt = 0): Promise<void> {
    try {
      const device: any = (
        await this.platform.httpClient.get(`${DeviceURL}/waterLeakDetectors/${this.device.deviceID}`, {
          params: {
            locationId: this.location.locationID,
          },
        })
      ).data
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} (refreshStatus) device: ${JSON.stringify(device)}`)
      await this.parseStatus(device as resideoDevice & devicesConfig)
      await this.updateHomeKitCharacteristics()
      this.statusReceived('refreshStatus')
    } catch (e: any) {
      const action = 'refreshStatus'
      this.retry(action, attempt, next => this.refreshStatus(next), () => this.changes.busy)
      await this.resideoAPIError(e, action)
      this.statusFailed(action, attempt, e)
    }
  }

  private async pushChanges(active: CharacteristicValue): Promise<void> {
    const action = 'pushChanges'
    const payload: payload = {
      state: active === this.hap.Characteristic.Active.ACTIVE
        ? 'open'
        : 'closed',
    }
    try {
      await this.platform.httpClient.post(`${DeviceURL}/waterLeakDetectors/${this.device.deviceID}`, payload, {
        params: {
          locationId: this.location.locationID,
        },
      })
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} pushChanges: ${JSON.stringify(payload)}`)
      await this.statusCode(200, action)
      // Only now: a valve which did not close must not say it is closed
      this.Valve.Active = active
      this.accessory.context.Active = active
    } finally {
      this.track(interval(this.deviceRefreshRate * 500)
        .pipe(skipWhile(() => this.changes.busy), take(1))
        .subscribe(async () => {
          await this.refreshStatus()
        }))
    }
  }

  async updateHomeKitCharacteristics(): Promise<void> {
    if (this.Valve.Active === undefined || this.Valve.InUse === undefined) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Active: ${this.Valve.Active}, InUse: ${this.Valve.InUse}`)
      return
    }
    this.Valve.Service.updateCharacteristic(this.hap.Characteristic.Active, this.Valve.Active)
    this.accessory.context.Active = this.Valve.Active
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic Active: ${this.Valve.Active}`)

    this.Valve.Service.updateCharacteristic(this.hap.Characteristic.InUse, this.Valve.InUse)
    this.accessory.context.InUse = this.Valve.InUse
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} updateCharacteristic InUse: ${this.Valve.InUse}`)
  }

  /** Resolves once Resideo has the change, so HomeKit hears about a failure */
  async setActive(value: CharacteristicValue): Promise<void> {
    this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} Set Active: ${value}`)
    try {
      await this.changes.request({ active: value })
    } catch (e: any) {
      await this.resideoAPIError(e, 'pushChanges')
      this.errorLog(`${this.device.deviceClass} ${this.accessory.displayName} failed pushChanges, Error Message: ${JSON.stringify(e.message)}`)
      throw noResponse(this.hap)
    }
  }

  async getValveConfigSettings(accessory: PlatformAccessory, device: resideoDevice & devicesConfig) {
    switch (device.valve?.valveType) {
      case 1:
        this.valveType = this.hap.Characteristic.ValveType.IRRIGATION
        break
      case 2:
        this.valveType = this.hap.Characteristic.ValveType.SHOWER_HEAD
        break
      case 3:
        this.valveType = this.hap.Characteristic.ValveType.WATER_FAUCET
        break
      default:
        this.valveType = this.hap.Characteristic.ValveType.GENERIC_VALVE
    }
    accessory.context.valveType = this.valveType
  }

  async apiError(e: any): Promise<void> {
    this.Valve.Service.updateCharacteristic(this.hap.Characteristic.Active, e)
  }
}
