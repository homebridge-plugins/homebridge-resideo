/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * device.ts: homebridge-resideo.
 */
import type { ClusterStateMap, MatterAccessory, MatterAccessoryPart, MatterAPI } from 'homebridge'

import type { ResideoPlatform } from '../../Platform.HAP.js'
import type { devicesConfig, location, resideoDevice } from '../../settings.js'

import { formatFirmwareVersion, MAX_FAILED_POLLS, safeTimerMs } from '../../utils.js'
import { SETTLE_MS } from '../shared-thermostat.js'
import { CommandQueue } from './command-queue.js'

/** Matter refuses a name longer than this */
const MAX_NAME_LENGTH = 32

/** The level under which a battery is low, as in the HomeKit version */
const LOW_BATTERY_PERCENT = 15

export type Device = resideoDevice & devicesConfig

export type ClusterStates = { [K in keyof ClusterStateMap]?: Partial<ClusterStateMap[K]> } & Record<string, Record<string, unknown>>

/** One thing the device shows, such as its fan. The state of it comes from `states()`. */
export interface Part extends Omit<MatterAccessoryPart, 'clusters'> {
  /** What does not change while the plugin runs, such as the temperature limits */
  fixed?: ClusterStates
}

/** Settings a room sensor or a room thermostat can have of its own */
export interface OwnSettings {
  logging?: string
  refreshRate?: number
  pushRate?: number
}

export interface MatterDeviceOptions {
  /** What makes the accessory unique, and the same after every restart */
  key: string
  displayName: string
  serialNumber: string
  model: string
  firmware?: string
  own?: OwnSettings
}

/**
 * A Resideo device as a Matter accessory.
 *
 * Matter reads the state Homebridge holds, so this asks Resideo for the status
 * every so often and passes it on.
 */
export abstract class MatterDevice {
  readonly uuid: string
  readonly displayName: string
  protected readonly matter: MatterAPI
  private readonly options: MatterDeviceOptions
  private readonly logging: string
  private readonly refreshMs: number
  private readonly pushMs: number
  private readonly retries: number
  private readonly retryDelayMs: number
  private readonly queues: CommandQueue<any>[] = []
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private shownParts?: Part[]
  private pollTimer?: ReturnType<typeof setInterval>
  private polling = false
  private stopped = false
  private settledAt = 0
  private failedPolls = 0
  private isReachable = true

  constructor(
    protected readonly platform: ResideoPlatform,
    protected readonly location: location,
    protected device: Device,
    options: MatterDeviceOptions,
  ) {
    this.matter = platform.api.matter!
    this.options = options
    this.uuid = this.matter.uuid.generate(options.key)
    this.displayName = options.displayName.slice(0, MAX_NAME_LENGTH).trim()

    // The config UI saves 'default' for "use the level above"
    this.logging = [options.own?.logging, device.logging, platform.platformLogging]
      .find(level => level && level !== 'default') ?? 'standard'
    this.refreshMs = safeTimerMs((options.own?.refreshRate ?? device.refreshRate ?? platform.platformRefreshRate ?? 120) * 1000)
    this.pushMs = (options.own?.pushRate ?? device.pushRate ?? platform.platformPushRate ?? 0.1) * 1000
    this.retries = device.retry
      ? device.maxRetries ?? platform.platformMaxRetries ?? 1
      : 0
    this.retryDelayMs = safeTimerMs((device.delayBetweenRetries ?? platform.platformDelayBetweenRetries ?? 5) * 1000)
  }

  /** The things this device shows, without the ones hidden in the settings */
  protected abstract parts(): Part[]

  /** The latest state of every part, by part id */
  protected abstract states(): Record<string, ClusterStates>

  /** Ask Resideo for the latest status and keep it */
  protected abstract fetchStatus(): Promise<void>

  /** Whether Resideo gives the state this device is for. Without it, the device is shown as not reachable. */
  protected get isStateKnown(): boolean {
    return true
  }

  /** The battery, for a device that has one */
  protected battery(): ClusterStates {
    return {}
  }

  /** The parts are chosen once: Homebridge cannot add one to a running accessory */
  private get visibleParts(): Part[] {
    this.shownParts ??= this.parts()
    return this.shownParts
  }

  /** Whether everything this device could show is hidden in the settings */
  get isEmpty(): boolean {
    return this.visibleParts.length === 0
  }

  /** What Homebridge needs to register the device */
  toAccessory(): MatterAccessory {
    const states = this.states()
    const parts = this.visibleParts.map(({ fixed, ...part }) => {
      const state = states[part.id]
      const clusters: ClusterStates = {}
      for (const name of new Set([
        ...Object.keys(fixed ?? {}),
        ...Object.keys(state ?? {}),
      ])) {
        clusters[name] = {
          ...fixed?.[name],
          ...state?.[name],
        }
      }
      return { ...part, clusters }
    })
    const firmware = formatFirmwareVersion(this.device.firmware ?? this.options.firmware ?? this.platform.version)
    const accessory = {
      UUID: this.uuid,
      displayName: this.displayName,
      serialNumber: this.options.serialNumber,
      manufacturer: 'Resideo',
      model: this.options.model,
      firmwareRevision: firmware,
      hardwareRevision: firmware,
      context: { deviceID: this.device.deviceID },
    }

    // One thing to show is a plain accessory. Several are put together, so they
    // stay one accessory, as they are in HomeKit.
    if (parts.length === 1) {
      const [{ deviceType, clusters, handlers }] = parts
      return {
        ...accessory,
        deviceType,
        clusters: {
          ...clusters,
          ...this.battery(),
        },
        handlers,
      }
    }
    return {
      ...accessory,
      deviceType: this.matter.deviceTypes.BridgedNode,
      clusters: this.battery(),
      parts,
    }
  }

  /**
   * Whether Homebridge has the accessory. Registering one that Matter refuses
   * does not fail: Homebridge logs why, skips it and carries on.
   */
  async isRegistered(): Promise<boolean> {
    const [part] = this.visibleParts
    const [cluster] = Object.keys(this.states()[part.id])
    return await this.matter.getAccessoryState(this.uuid, cluster, this.partId(part.id)) !== undefined
  }

  /** Show the current status, then keep it up to date */
  async start(): Promise<void> {
    // A restored accessory has the state of the last run, not the one it was registered with
    await this.report()
    // The platform shows a restored accessory as not reachable until this
    this.isReachable = this.isStateKnown
    await this.update({
      bridgedDeviceBasicInformation: { reachable: this.isReachable },
    })
    this.pollTimer = setInterval(() => this.refresh(), this.refreshMs)
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.pollTimer)
    this.timers.forEach(timer => clearTimeout(timer))
    this.timers.clear()
    this.queues.forEach(queue => queue.stop())
  }

  /** Get the latest status from Resideo, unless a change is on its way there */
  async refresh(): Promise<void> {
    if (this.polling || this.isChanging()) {
      return
    }
    this.polling = true
    try {
      await this.withRetries(() => this.fetchStatus())
      await this.showReachable(true)
      // A change made in the meantime is newer than this status
      if (!this.isChanging()) {
        await this.report()
      }
    } catch (error) {
      this.logError(`could not get the status from Resideo: ${reason(error)}`)
      await this.showReachable(false)
    } finally {
      this.polling = false
    }
  }

  /**
   * Say that the device cannot be reached after a few failed polls in a row.
   * Matter has no error for a single value, so without this a leak detector
   * would keep saying "no leak" for as long as Resideo cannot be reached.
   */
  private async showReachable(hasAnswered: boolean): Promise<void> {
    this.failedPolls = hasAnswered
      ? 0
      : this.failedPolls + 1
    const isReachable = this.failedPolls < MAX_FAILED_POLLS && this.isStateKnown
    if (isReachable !== this.isReachable) {
      this.isReachable = isReachable
      await this.update({
        bridgedDeviceBasicInformation: { reachable: isReachable },
      })
    }
  }

  /** A queue for commands which end up in the same request to Resideo */
  protected commandQueue<Wanted extends object>(send: (wanted: Partial<Wanted>) => Promise<void>): CommandQueue<Wanted> {
    const queue = new CommandQueue<Wanted>(this.pushMs, async (wanted) => {
      try {
        await this.withRetries(() => send(wanted))
      } catch (error) {
        this.logError(`Resideo did not accept the change: ${reason(error)}`)
        throw error
      }
      this.settledAt = Date.now() + SETTLE_MS
      // Show what the command itself does not set, such as the fan's speed
      this.later(() => this.report(), 0)
      this.later(() => this.refresh(), SETTLE_MS)
    })
    this.queues.push(queue)
    return queue
  }

  protected batteryState(percent: number | undefined, low: boolean): ClusterStates {
    return {
      powerSource: {
        status: 1, // active
        order: 0,
        description: 'Battery',
        batReplaceability: 2, // by the user
        batReplacementNeeded: low,
        batChargeLevel: low ? 1 : 0, // warning or ok
        ...(percent === undefined
          ? {}
          : {
              batPercentRemaining: Math.round(Math.min(Math.max(percent, 0), 100) * 2),
            }), // in half percents
      },
    }
  }

  protected isLowBattery(percent: number): boolean {
    return percent < LOW_BATTERY_PERCENT
  }

  protected logInfo(message: string): void {
    if (this.logging !== 'none') {
      this.platform.log.info(`${this.displayName}: ${message}`)
    }
  }

  protected logWarn(message: string): void {
    if (this.logging !== 'none') {
      this.platform.log.warn(`${this.displayName}: ${message}`)
    }
  }

  protected logError(message: string): void {
    if (this.logging !== 'none') {
      this.platform.log.error(`${this.displayName}: ${message}`)
    }
  }

  protected logDebug(message: string): void {
    if (this.logging === 'debug') {
      this.platform.log.info(`[DEBUG] ${this.displayName}: ${message}`)
    } else if (this.logging !== 'none') {
      this.platform.log.debug(`${this.displayName}: ${message}`)
    }
  }

  private isChanging(): boolean {
    return this.queues.some(queue => queue.busy) || Date.now() < this.settledAt
  }

  /** The id Homebridge knows a part by: none when it is the whole accessory */
  private partId(id: string): string | undefined {
    return this.visibleParts.length === 1
      ? undefined
      : id
  }

  private async report(): Promise<void> {
    if (this.queues.some(queue => queue.busy)) {
      return
    }
    const states = this.states()
    for (const { id } of this.visibleParts) {
      await this.update(states[id], this.partId(id))
    }
    await this.update(this.battery())
  }

  private async update(clusters: ClusterStates, partId?: string): Promise<void> {
    for (const [cluster, attributes] of Object.entries(clusters)) {
      try {
        await this.matter.updateAccessoryState(this.uuid, cluster, attributes, partId)
      } catch (error) {
        // Homebridge has logged the details
        this.logDebug(`could not update ${cluster}: ${reason(error)}`)
      }
    }
  }

  private async withRetries(task: () => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await task()
      } catch (error) {
        if (attempt >= this.retries || this.stopped) {
          throw error
        }
        this.logDebug(`trying again after: ${reason(error)}`)
        await new Promise<void>(resolve => this.later(resolve, this.retryDelayMs))
      }
    }
  }

  private later(task: () => void, ms: number): void {
    if (this.stopped) {
      return
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      task()
    }, ms)
    this.timers.add(timer)
  }
}

/** Only the message: the error itself also holds Resideo's full response */
export function reason(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error)
}
