/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * index.ts: homebridge-resideo.
 */
import type { API } from 'homebridge'

import { ResideoPlatform } from './Platform.HAP.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'

// Register our platform with homebridge.
export default (api: API): void => {
  // Devices always go through HomeKit, also when the bridge has Matter on: the
  // plugin has no Matter version of any Resideo device to register
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, ResideoPlatform)
}
