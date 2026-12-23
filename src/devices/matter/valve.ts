/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * valve.ts: homebridge-resideo.
 */
import type { ClusterStates, Device, Part } from './device.js'

import { DeviceURL } from '../../settings.js'
import { MatterDevice } from './device.js'

export class MatterValve extends MatterDevice {
  private readonly commands = this.commandQueue<{ open: boolean }>(change => this.sendChange(change.open!))

  protected parts(): Part[] {
    return [
      {
        id: 'valve',
        displayName: this.displayName,
        deviceType: this.matter.deviceTypes.WaterValve,
        handlers: {
          valveConfigurationAndControl: {
            open: () => this.commands.request({ open: true }),
            close: () => this.commands.request({ open: false }),
          },
        },
      },
    ]
  }

  protected states(): Record<string, ClusterStates> {
    const state = this.device.actuatorValve?.valveStatus?.toLowerCase() === 'open'
      ? 1
      : 0
    return {
      valve: {
        valveConfigurationAndControl: { currentState: state, targetState: state },
      },
    }
  }

  protected async fetchStatus(): Promise<void> {
    const { data } = await this.platform.httpClient.get<Device>(`${DeviceURL}/waterLeakDetectors/${this.device.deviceID}`, {
      params: { locationId: this.location.locationID },
    })
    this.device = {
      ...this.device,
      ...data,
    }
  }

  private async sendChange(open: boolean): Promise<void> {
    const state = open ? 'open' : 'closed'
    this.logInfo(`sending ${state} to Resideo`)
    await this.platform.httpClient.post(`${DeviceURL}/waterLeakDetectors/${this.device.deviceID}`, { state }, {
      params: { locationId: this.location.locationID },
    })
    this.device = {
      ...this.device,
      actuatorValve: {
        ...this.device.actuatorValve,
        valveStatus: open ? 'Open' : 'Closed',
      },
    }
  }
}
