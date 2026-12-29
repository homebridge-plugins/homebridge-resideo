/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * device.ts: homebridge-resideo.
 */
import type { API, CharacteristicValue, HAP, Logging, PlatformAccessory } from 'homebridge'

import type { ResideoPlatform } from '../Platform.HAP.js'
import type { devicesConfig, location, resideoDevice, ResideoPlatformConfig, sensorAccessory, T9groups } from '../settings.js'

import { interval, Subscription } from 'rxjs'
import { skipWhile, take, takeWhile } from 'rxjs/operators'

import { endNoResponse, noResponse } from '../no-response.js'
import { formatFirmwareVersion, MAX_FAILED_POLLS, MAX_TIMER_MS, safeTimerMs } from '../utils.js'
import { CommandQueue } from './matter/command-queue.js'

/** HomeKit gives up on a command after 9 seconds, so a longer 'Push Rate' cannot be used for one */
const MAX_COMMAND_DELAY = 5

// Devices keep their controlling class instance on the accessory itself,
// the same pattern as the other plugins in this org
declare module 'homebridge' {
  interface PlatformAccessory {
    control?: deviceBase
  }
}

export abstract class deviceBase {
  /**
   * Anything this device subscribed to. Homebridge emits 'shutdown' so a plugin
   * can stop its own work; without this the polling intervals kept calling the
   * Resideo API while the bridge was tearing down, and held the process open.
   */
  private readonly subscriptions = new Set<Subscription>()
  /** The retry which is waiting, by what it does again */
  private readonly retries = new Map<string, Subscription>()
  private stopped = false
  /** How often each status request failed since its last good answer */
  private readonly failedPolls = new Map<string, number>()
  private hasStatus = false
  /** How many changes Resideo has accepted. A status asked for before the last one is out of date. */
  protected changesMade = 0

  /** Register a subscription so it is torn down on shutdown. */
  protected track(subscription: Subscription): Subscription {
    if (this.stopped) {
      subscription.unsubscribe()
      return subscription
    }
    this.subscriptions.add(subscription)
    subscription.add(() => this.subscriptions.delete(subscription))
    return subscription
  }

  /**
   * After a failure, try again later when 'Retry' is on. The number of the
   * attempt goes along with it, so it ends after 'Max Retries'. Without that,
   * every failed retry started new ones of its own, more and more of them for as
   * long as Resideo could not be reached.
   *
   * Only one retry of each action waits at a time, so the ones of two status
   * requests do not add up either.
   */
  protected retry(action: string, attempt: number, again: (attempt: number) => Promise<void>, isBusy: () => boolean = () => false): void {
    this.retries.get(action)?.unsubscribe()
    if (!this.device.retry || attempt >= this.deviceMaxRetries) {
      return
    }
    this.retries.set(action, this.track(interval(this.deviceDelayBetweenRetries)
      .pipe(skipWhile(isBusy), take(1))
      .subscribe(async () => {
        await again(attempt + 1)
      })))
  }

  /**
   * A queue for commands which end up in the same request to Resideo. The new
   * values are only kept once Resideo has them: a thermostat which could not be
   * turned off must not say that it is off.
   */
  protected commandQueue<Wanted extends object>(action: string, send: (wanted: Partial<Wanted>) => Promise<void>, afterwards: () => void): CommandQueue<Wanted> {
    const queue = new CommandQueue<Wanted>(Math.min(this.devicePushRate, MAX_COMMAND_DELAY) * 1000, async (wanted) => {
      try {
        await this.withRetries(() => send(wanted), () => queue.hasNewer)
      } catch (e: any) {
        this.resideoAPIError(e, action)
        this.errorLog(`${this.device.deviceClass} ${this.accessory.displayName} failed ${action}, Error Message: ${JSON.stringify(e.message)}`)
        throw e
      } finally {
        afterwards()
      }
    })
    this.track(new Subscription(() => queue.stop()))
    return queue
  }

  /** Resolves once Resideo has the change, so HomeKit hears about a failure */
  protected async request<Wanted extends object>(queue: CommandQueue<Wanted>, change: Partial<Wanted>): Promise<void> {
    try {
      await queue.request(change)
    } catch {
      throw noResponse(this.hap)
    }
  }

  /** Send a change, and again later when 'Retry' is on, unless there is a newer change by then */
  private async withRetries(send: () => Promise<void>, isReplaced: () => boolean): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send()
      } catch (e) {
        if (!this.device.retry || attempt >= this.deviceMaxRetries) {
          throw e
        }
        const end = Date.now() + this.deviceDelayBetweenRetries
        await new Promise<void>((resolve) => {
          this.track(interval(100)
            .pipe(takeWhile(() => Date.now() < end && !isReplaced()))
            .subscribe())
            .add(resolve)
        })
        if (this.stopped || isReplaced()) {
          throw e
        }
      }
    }
  }

  /** Resideo answered a status request, so what this device shows is right again */
  protected statusReceived(action: string): void {
    this.hasStatus = true
    this.failedPolls.delete(action)
  }

  /** A status request failed. Its retries belong to the same poll, so they do not count. */
  protected statusFailed(action: string, attempt: number, error: Error): void {
    if (attempt === 0) {
      this.failedPolls.set(action, (this.failedPolls.get(action) ?? 0) + 1)
    }
    if (this.isUnknown) {
      this.apiError(error)
    }
  }

  /**
   * Whether the values are too old to show. One failed poll is not enough, but
   * before the first good answer there are only the values of the last run.
   */
  private get isUnknown(): boolean {
    const failed = Math.max(0, ...this.failedPolls.values())
    return failed >= MAX_FAILED_POLLS || (failed > 0 && !this.hasStatus)
  }

  /**
   * What an onGet handler answers. HomeKit only shows "No Response" when the
   * handler throws: an error given to updateCharacteristic is lost at the next
   * read. Without this a leak detector would say "no leak" for a whole outage.
   * A value which Resideo does not give is undefined.
   */
  protected current(value: CharacteristicValue | undefined): CharacteristicValue {
    if (this.isUnknown || value === undefined) {
      throw noResponse(this.hap)
    }
    return value
  }

  /**
   * Show the state from the list this device was found in, until Resideo answers
   * for the device itself. That takes up to 30 seconds, in which a made-up value
   * could say that there is no leak.
   */
  protected async showListedStatus(parse: () => Promise<void>): Promise<void> {
    try {
      await parse()
      await this.updateHomeKitCharacteristics()
    } catch (e: any) {
      this.debugLog(`${this.device.deviceClass} ${this.accessory.displayName} has no complete status in the device list: ${e.message}`)
    }
  }

  /** Give the values to HomeKit */
  abstract updateHomeKitCharacteristics(): Promise<void>

  /** Show an error for every value which has no onGet handler */
  protected abstract apiError(e: any): Promise<void>

  /** Stop everything this device started. Called by the platform on shutdown. */
  public shutdown(): void {
    this.stopped = true
    this.subscriptions.forEach(s => s.unsubscribe())
  }

  public readonly api: API
  public readonly log: Logging
  public readonly config!: ResideoPlatformConfig
  protected readonly hap: HAP

  // Config
  protected deviceLogging!: string
  protected deviceRefreshRate!: number
  protected devicePushRate!: number
  protected deviceFirmwareVersion!: string
  protected deviceMaxRetries!: number
  protected deviceDelayBetweenRetries!: number

  constructor(
    protected readonly platform: ResideoPlatform,
    protected accessory: PlatformAccessory,
    protected location: location,
    protected device: resideoDevice & devicesConfig,
    public sensorAccessory?: sensorAccessory,
    public readonly group?: T9groups,
  ) {
    this.api = this.platform.api
    this.log = this.platform.log
    this.config = this.platform.config
    this.hap = this.api.hap
    endNoResponse(this.hap, accessory)

    this.getDeviceLogSettings(device)
    this.getDeviceRateSettings(device)
    this.getDeviceConfigSettings(device)
    this.getDeviceContext(accessory, device, sensorAccessory)

    // Set accessory information
    accessory
      .getService(this.hap.Service.AccessoryInformation)!
      .setCharacteristic(this.hap.Characteristic.Manufacturer, 'Resideo')
      .setCharacteristic(this.hap.Characteristic.Name, accessory.displayName)
      .setCharacteristic(this.hap.Characteristic.ConfiguredName, accessory.displayName)
      .setCharacteristic(this.hap.Characteristic.Model, accessory.context.model)
      .setCharacteristic(this.hap.Characteristic.SerialNumber, accessory.context.deviceID)
      .setCharacteristic(this.hap.Characteristic.FirmwareRevision, this.deviceFirmwareVersion)
      .getCharacteristic(this.hap.Characteristic.FirmwareRevision)
      .updateValue(this.deviceFirmwareVersion)
  }

  async getDeviceLogSettings(device: resideoDevice & devicesConfig): Promise<void> {
    // The config UI saves 'default' for "use the plugin logging level", which
    // must inherit exactly as a missing value always has.
    const deviceLogging = device.logging === 'default'
      ? undefined
      : device.logging
    this.deviceLogging = deviceLogging ?? this.platform.platformLogging ?? 'standard'
    const logging = deviceLogging
      ? 'Device Config'
      : this.platform.platformLogging ? 'Platform Config' : 'Default'
    await this.debugLog(`Using ${logging} Logging: ${this.deviceLogging}`)
  }

  async getDeviceRateSettings(device: resideoDevice & devicesConfig): Promise<void> {
    // refreshRate
    // Clamped in seconds here, so that every `deviceRefreshRate * 1000` below
    // stays inside what a Node timer can hold. Over the limit a timer does not
    // throw - it silently drops to 1 ms, so a slow poll would turn into a flood
    // of calls at the Resideo API.
    this.deviceRefreshRate = Math.min(
      device.thermostat?.roomsensor?.refreshRate ?? device.thermostat?.roompriority?.refreshRate ?? device.refreshRate ?? this.platform.platformRefreshRate ?? 120,
      MAX_TIMER_MS / 1000,
    )
    const refreshRate = device.thermostat?.roomsensor?.refreshRate
      ? 'Room Sensor Config'
      : device.thermostat?.roompriority?.refreshRate
        ? 'Room Priority Config'
        : device.refreshRate
          ? 'Device Config'
          : this.platform.platformRefreshRate ? 'Platform Config' : 'Default'
    // updateRate used to be parsed and echoed back here, which made it look
    // accepted. Nothing has ever read it, at either level, and it is in no
    // settings schema - polling uses refreshRate and command sends use pushRate.
    // pushRate
    this.devicePushRate = device.pushRate ?? this.platform.platformPushRate ?? 0.1
    const pushRate = device.pushRate
      ? 'Device Config'
      : this.platform.platformPushRate ? 'Platform Config' : 'Default'
    await this.debugLog(`Using ${refreshRate} refreshRate: ${this.deviceRefreshRate}, ${pushRate} pushRate: ${this.devicePushRate}`)
    // maxRetries. These two were parsed, stored and logged but read nowhere, so a
    // setting the owner changed made no difference at all - every retry path was a
    // hardcoded single attempt after five seconds. They are honoured now, and the
    // defaults are what that hardcoded behaviour was, so nothing changes for
    // anyone who has not set them.
    this.deviceMaxRetries = device.maxRetries ?? this.platform.platformMaxRetries ?? 1
    const maxRetries = device.maxRetries
      ? 'Device Config'
      : this.platform.platformMaxRetries ? 'Platform Config' : 'Default'
    await this.debugLog(`Using ${maxRetries} maxRetries: ${this.deviceMaxRetries}`)
    // delayBetweenRetries
    this.deviceDelayBetweenRetries = device.delayBetweenRetries ?? this.platform.platformDelayBetweenRetries ?? 5
    this.deviceDelayBetweenRetries = safeTimerMs(this.deviceDelayBetweenRetries * 1000)
    const delayBetweenRetries = device.delayBetweenRetries
      ? 'Device Config'
      : this.platform.platformDelayBetweenRetries ? 'Platform Config' : 'Default'
    await this.debugLog(`Using ${delayBetweenRetries} delayBetweenRetries: ${this.deviceDelayBetweenRetries}`)
  }

  async getDeviceConfigSettings(device: resideoDevice & devicesConfig): Promise<void> {
    const deviceConfig = {}
    const properties = [
      'logging',
      'refreshRate',
      'pushRate',
      'external',
      'retry',
      'maxRetries',
      'delayBetweenRetries',
    ]
    properties.forEach((prop) => {
      if (device[prop] !== undefined) {
        deviceConfig[prop] = device[prop]
      }
    })
    let thermostatConfig = {}
    if (device.thermostat) {
      thermostatConfig = device.thermostat
    }
    let leaksensorConfig = {}
    if (device.leaksensor) {
      leaksensorConfig = device.leaksensor
    }
    let valveConfig = {}
    if (device.valve) {
      valveConfig = device.valve
    }
    const config = Object.assign({}, deviceConfig, thermostatConfig, leaksensorConfig, valveConfig)
    if (Object.entries(config).length !== 0) {
      this.debugSuccessLog(`Config: ${JSON.stringify(config)}`)
    }
  }

  async getDeviceContext(accessory: PlatformAccessory, device: resideoDevice & devicesConfig, sensorAccessory?: sensorAccessory): Promise<void> {
    // Context Information
    if (sensorAccessory?.accessoryAttribute) {
      accessory.context.model = sensorAccessory.accessoryAttribute.model
      accessory.context.deviceID = sensorAccessory.accessoryAttribute.serialNumber
      accessory.context.deviceType = sensorAccessory.accessoryAttribute.type
    } else if (device.deviceClass) {
      accessory.context.model = device.deviceClass ?? device.deviceModel
      accessory.context.deviceID = device.deviceID
      accessory.context.deviceType = device.deviceType
    }
    // FirmwareRevision
    const deviceFirmwareVersion = device.firmware ?? sensorAccessory?.accessoryAttribute.softwareRevision ?? device.firmwareVersion ?? device.thermostatVersion ?? this.platform.version ?? '0.0.0'
    this.deviceFirmwareVersion = formatFirmwareVersion(deviceFirmwareVersion)
    accessory
      .getService(this.hap.Service.AccessoryInformation)!
      .setCharacteristic(this.hap.Characteristic.HardwareRevision, this.deviceFirmwareVersion)
      .setCharacteristic(this.hap.Characteristic.SoftwareRevision, this.deviceFirmwareVersion)
      .setCharacteristic(this.hap.Characteristic.FirmwareRevision, this.deviceFirmwareVersion)
      .getCharacteristic(this.hap.Characteristic.FirmwareRevision)
      .updateValue(this.deviceFirmwareVersion)
    this.debugSuccessLog(`deviceFirmwareVersion: ${this.deviceFirmwareVersion}`)
  }

  async statusCode(statusCode: number, action: string): Promise<void> {
    switch (statusCode) {
      case 200:
        this.debugLog(`${this.device.deviceClass}: ${this.accessory.displayName} Standard Response, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 400:
        this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} Bad Request, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 401:
        this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} Unauthorized, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 403:
        this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} Forbidden, The request has been authenticated but does not have appropriate permissions, or a requested resource is not found, statusCode: ${statusCode}`)
        break
      case 404:
        this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} Not Found, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 429:
        this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} Too Many Requests, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 500:
        this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} Internal Server Error (Meater Server), statusCode: ${statusCode}, Action: ${action}`)
        break
      default:
        this.infoLog(`${this.device.deviceClass}: ${this.accessory.displayName} Unknown statusCode: ${statusCode}, Action: ${action}, Report Bugs Here: https://bit.ly/homebridge-resideo-bug-report`)
    }
  }

  async resideoAPIError(e: any, action: string): Promise<void> {
    if (e.message.includes('400')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Bad Request`)
      this.debugLog('The client has issued an invalid request. This is commonly used to specify validation errors in a request payload.')
    } else if (e.message.includes('401')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Unauthorized Request`)
      this.debugLog('Authorization for the API is required, but the request has not been authenticated.')
    } else if (e.message.includes('403')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Forbidden Request`)
      this.debugLog('The request has been authenticated but does not have appropriate permissions, or a requested resource is not found.')
    } else if (e.message.includes('404')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Requst Not Found`)
      this.debugLog('Specifies the requested path does not exist.')
    } else if (e.message.includes('406')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Request Not Acceptable`)
      this.debugLog('The client has requested a MIME type via the Accept header for a value not supported by the server.')
    } else if (e.message.includes('415')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Unsupported Requst Header`)
      this.debugLog('The client has defined a contentType header that is not supported by the server.')
    } else if (e.message.includes('422')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Unprocessable Entity`)
      this.debugLog(
        'The client has made a valid request, but the server cannot process it.'
        + ' This is often used for APIs for which certain limits have been exceeded.',
      )
    } else if (e.message.includes('429')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Too Many Requests`)
      this.debugLog('The client has exceeded the number of requests allowed for a given time window.')
    } else if (e.message.includes('500')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action}, Internal Server Error`)
      this.debugLog('An unexpected error on the SmartThings servers has occurred. These errors should be rare.')
    } else {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to ${action},`)
    }
    if (this.deviceLogging.includes('debug')) {
      this.errorLog(`${this.device.deviceClass}: ${this.accessory.displayName} failed to pushChanges, Error Message: ${JSON.stringify(e.message)}`)
    }
  }

  /**
   * Logging for Device
   */
  async infoLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      this.log.info(`${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
    }
  }

  async successLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      this.log.success(`${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
    }
  }

  async debugSuccessLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      if (this.deviceLogging?.includes('debug')) {
        this.log.success(`[DEBUG] ${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
      }
    }
  }

  async warnLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      this.log.warn(`${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
    }
  }

  async debugWarnLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      if (this.deviceLogging?.includes('debug')) {
        this.log.warn(`[DEBUG] ${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
      }
    }
  }

  async errorLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      this.log.error(`${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
    }
  }

  async debugErrorLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      if (this.deviceLogging?.includes('debug')) {
        this.log.error(`[DEBUG] ${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
      }
    }
  }

  async debugLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      if (this.deviceLogging === 'debug') {
        this.log.info(`[DEBUG] ${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
      } else {
        this.log.debug(`${this.device.deviceType}: ${this.accessory.displayName}`, String(...log))
      }
    }
  }

  async enablingDeviceLogging(): Promise<boolean> {
    // `??` only falls through on null or undefined, and `.includes()` returns a
    // boolean, so the right-hand side was unreachable. Setting the logging level
    // to "standard" therefore silenced every device line, errors included - an
    // owner with a misbehaving thermostat got nothing at all in the log.
    return this.deviceLogging.includes('debug') || this.deviceLogging === 'standard'
  }
}
