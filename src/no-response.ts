import type { Characteristic, HAP, HapStatusError, PlatformAccessory } from 'homebridge'

/** What the accessory shows and does. Its names and information stay readable. */
function characteristicsOf(hap: HAP, accessory: PlatformAccessory): Characteristic[] {
  const { AccessoryInformation } = hap.Service
  const { ConfiguredName, Name } = hap.Characteristic
  return accessory.services
    .filter(({ UUID }) => UUID !== AccessoryInformation.UUID)
    .flatMap(({ characteristics }) => characteristics)
    .filter(({ UUID }) => UUID !== Name.UUID && UUID !== ConfiguredName.UUID)
}

/** What a handler throws to make HomeKit show "No Response" */
export function noResponse(hap: HAP): HapStatusError {
  return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
}

/**
 * Let a restored accessory say "No Response" until its device is found. Without
 * a device it only has the values of the last run: a leak detector would keep
 * saying there is no leak, and a valve would accept a command and do nothing.
 */
export function showNoResponse(hap: HAP, accessory: PlatformAccessory): void {
  const refuse = () => {
    throw noResponse(hap)
  }
  for (const characteristic of characteristicsOf(hap, accessory)) {
    characteristic.onGet(refuse)
    characteristic.onSet(refuse)
  }
}

/** The device is found, and brings its own values and commands */
export function endNoResponse(hap: HAP, accessory: PlatformAccessory): void {
  for (const characteristic of characteristicsOf(hap, accessory)) {
    characteristic.removeOnGet()
    characteristic.removeOnSet()
    characteristic.statusCode = hap.HAPStatus.SUCCESS
  }
}
