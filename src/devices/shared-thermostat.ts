import type { ChangeableValues, resideoDevice } from '../settings.js'

/** How long Resideo can take to show a change in the status it returns */
export const SETTLE_MS = 15000

/** What Resideo says now about the mode of a thermostat */
export type CurrentMode = Pick<resideoDevice, 'operationStatus'> & { changeableValues: Partial<ChangeableValues> }

/**
 * What the accessory of a thermostat and the ones of its rooms have to know of
 * each other, as they all change the same thermostat.
 *
 * A change of a temperature also has the mode in it. With the mode of the last
 * status, that would turn a heater on again which somebody has turned off since.
 */
export class SharedThermostat {
  private last: Promise<void> = Promise.resolve()
  private accepted?: { mode: string, until: number }
  private answer?: { askedAt: number, current: CurrentMode }

  /**
   * Send a change to Resideo, one at a time for this thermostat. Without a mode
   * in it, `send` gets the one the thermostat has now. When that is not known,
   * nothing is sent.
   */
  change(mode: string | undefined, ask: () => Promise<resideoDevice>, send: (current?: CurrentMode) => Promise<void>): Promise<void> {
    const since = Date.now()
    const change = this.last.then(async () => {
      if (mode === undefined) {
        await send(await this.currentMode(since, ask))
        return
      }
      // A request which fails can still have changed the mode
      this.accepted = undefined
      this.answer = undefined
      await send()
      this.accepted = { mode, until: Date.now() + SETTLE_MS }
    })
    this.last = change.catch(() => {})
    return change
  }

  private async currentMode(since: number, ask: () => Promise<resideoDevice>): Promise<CurrentMode> {
    // Resideo can still give the mode from before this one
    if (this.accepted && Date.now() < this.accepted.until) {
      return {
        changeableValues: { mode: this.accepted.mode },
      }
    }
    // Changes made together, such as those of a scene for several rooms, need one answer
    if (!this.answer || this.answer.askedAt < since) {
      const askedAt = Date.now()
      const { changeableValues, operationStatus } = await ask()
      if (!changeableValues?.mode) {
        throw new Error('Resideo did not give the mode of the thermostat')
      }
      const { mode, heatCoolMode, autoChangeoverActive } = changeableValues
      this.answer = {
        askedAt,
        current: {
          operationStatus,
          changeableValues: { mode, heatCoolMode, autoChangeoverActive },
        },
      }
    }
    return this.answer.current
  }
}

const thermostats = new WeakMap<object, Map<string, SharedThermostat>>()

/** The same one for every accessory of this thermostat */
export function sharedThermostat(platform: object, deviceID: string | number): SharedThermostat {
  const known = thermostats.get(platform) ?? new Map<string, SharedThermostat>()
  thermostats.set(platform, known)
  const shared = known.get(String(deviceID)) ?? new SharedThermostat()
  known.set(String(deviceID), shared)
  return shared
}

/** The device with the mode it has now */
export function withCurrentMode<Device extends resideoDevice>(device: Device, { changeableValues, operationStatus }: CurrentMode): Device {
  return {
    ...device,
    operationStatus: operationStatus ?? device.operationStatus,
    changeableValues: {
      ...device.changeableValues!,
      ...changeableValues,
    },
  }
}
