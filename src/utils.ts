/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * util.ts: homebridge-resideo platform class.
 */
import type { API, Logging, PlatformPluginConstructor } from 'homebridge'

import type { ConvertUnitsOption, ResideoPlatformConfig } from './settings.js'

/** Older versions send a plugin's own fan and thermostat updates back to it as commands */
const MATTER_HOMEBRIDGE_VERSION = '2.5.1'

type PlatformClass = new (log: Logging, config: ResideoPlatformConfig, api: API) => InstanceType<PlatformPluginConstructor>

/**
 * Whether the devices are shown with Matter: when it is on for this bridge, and
 * not turned off in the settings
 */
export function usesMatter(log: Logging, config: ResideoPlatformConfig, api: API): boolean {
  const { preferMatter = true, enableMatter = true } = config?.options ?? {}
  if (!preferMatter || !enableMatter || !api.isMatterEnabled?.()) {
    return false
  }
  if (!api.versionGreaterOrEqual(MATTER_HOMEBRIDGE_VERSION)) {
    log.warn(`Matter needs Homebridge v${MATTER_HOMEBRIDGE_VERSION} or later, so your devices use HomeKit until you update`)
    return false
  }
  return true
}

/**
 * The platform to register. Which of the two it is depends on the config, which
 * Homebridge only gives when it creates the platform.
 */
export function choosePlatform(HomeKitPlatform: PlatformClass, MatterPlatform: PlatformClass): PlatformPluginConstructor {
  return class {
    constructor(log: Logging, config: ResideoPlatformConfig, api: API) {
      return usesMatter(log, config, api)
        ? new MatterPlatform(log, config, api)
        : new HomeKitPlatform(log, config, api)
    }
  } as unknown as PlatformPluginConstructor
}

/**
 * Converts the value to celsius if the temperature units are in Fahrenheit
 */
export function toCelsius(value: number, unit: number): number {
  if (unit === 0) {
    return value
  }

  // celsius should be to the nearest 0.5 degree
  return Math.round((5 / 9) * (value - 32) * 2) / 2
}

export function toCelsiusWithOverride(value: number, unit: number, convertUnits?: ConvertUnitsOption): number {
  if (convertUnits === 'fahrenheit') {
    return toCelsius(value, 1)
  }

  if (convertUnits === 'celsius') {
    return toCelsius(value, 0)
  }

  return toCelsius(value, unit)
}

/**
 * Converts the value to fahrenheit if the temperature units are in Fahrenheit
 */
export function toFahrenheit(value: number, unit: number): number {
  if (unit === 0) {
    return value
  }

  return Math.round((value * 9) / 5 + 32)
}

/** The way back from toCelsiusWithOverride, for what is sent to Resideo */
export function toFahrenheitWithOverride(value: number, unit: number, convertUnits?: ConvertUnitsOption): number {
  if (convertUnits === 'fahrenheit') {
    return toFahrenheit(value, 1)
  }

  if (convertUnits === 'celsius') {
    return toFahrenheit(value, 0)
  }

  return toFahrenheit(value, unit)
}

/** The name of the unit that goes with a temperature from toFahrenheitWithOverride */
export function unitNameWithOverride(units: string | undefined, convertUnits?: ConvertUnitsOption): string | undefined {
  switch (convertUnits) {
    case 'fahrenheit':
      return 'Fahrenheit'
    case 'celsius':
      return 'Celsius'
  }
  return units
}

/**
 * A temperature as Matter wants it, in hundredths of a degree Celsius. Not
 * rounded to half degrees like the HomeKit one, as that can bring the heating
 * and cooling temperatures closer together than Matter allows.
 */
export function toMatterTemperature(value: number, unit: number, convertUnits?: ConvertUnitsOption): number {
  const isFahrenheit = convertUnits === 'fahrenheit' || (convertUnits !== 'celsius' && unit !== 0)
  return Math.round((isFahrenheit
    ? (value - 32) * 5 / 9
    : value) * 100)
}

/**
 * A firmware version HomeKit and Matter accept, like 1.2.3 for V1.2.3-beta or 123
 */
export function formatFirmwareVersion(version: string | number | undefined): string {
  const cleaned = String(version ?? '0.0.0').replace(/^V|-.*$/g, '')
  return (cleaned.includes('.')
    ? cleaned
    : cleaned.split('').join('.')) || '0.0.0'
}

/**
 * Whether water can run through a shutoff valve, from the states Resideo lists
 * for it (see actuatorValve in settings.ts). Undefined when it gives none, or one
 * which is not in that list: "closed" has to be sure.
 */
export function isValveOpen(valveStatus: string | undefined): boolean | undefined {
  switch (valveStatus?.toLowerCase()) {
    case 'open':
    case 'opening':
    case 'closing':
    case 'notclose':
    case 'antiscaleopening':
    case 'antiscaleclosing':
      return true
    case 'close':
    case 'closed':
    case 'notopen':
      return false
  }
  return undefined
}

// Map HomeKit Modes to Resideo Modes
export enum HomeKitModes {
  Off = 0, // this.hap.Characteristic.TargetHeatingCoolingState.OFF
  Heat = 1, // this.hap.Characteristic.TargetHeatingCoolingState.HEAT
  Cool = 2, // this.hap.Characteristic.TargetHeatingCoolingState.COOL
  Auto = 3, // this.hap.Characteristic.TargetHeatingCoolingState.AUTO
}

// Don't change the order of these!
export enum ResideoModes {
  Off = 'Off',
  Heat = 'Heat',
  Cool = 'Cool',
  Auto = 'Auto',
};

/*
export enum holdModes {
  NoHold = 0, //this.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS
  TemporaryHold = 1, //this.hap.Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS
  PermanentHold = 2, //this.hap.Characteristic.ProgrammableSwitchEvent.LONG_PRESS
}

export enum fanModes {
  Auto = 0, //this.hap.Characteristic.TargetFanState.AUTO
  On = 1, //this.hap.Characteristic.TargetFanState.ON
}

export type resideoHold = {
  NoHold: 'NoHold',
  TemporaryHold: 'TemporaryHold',
  PermanentHold: 'PermanentHold'
}; */

/**
 * How many polls in a row can fail before a device shows that it cannot be
 * reached. With the usual two minutes between them that is after 4 to 6 minutes.
 */
export const MAX_FAILED_POLLS = 3

/**
 * The largest delay a Node timer can hold, because it is stored in a signed
 * 32-bit integer. Roughly 24.85 days.
 */
export const MAX_TIMER_MS = 2147483647

/**
 * Keep a computed delay inside the range a Node timer can represent.
 *
 * Going over the limit does not throw. Node prints a TimeoutOverflowWarning and
 * quietly sets the delay to 1 ms, so a timer meant to fire in weeks fires a
 * thousand times a second instead - which for a polling loop means hammering
 * the service it polls.
 *
 * Clamping means a delay longer than 24.85 days simply fires at 24.85 days,
 * which for every setting here is early rather than wrong.
 */
export function safeTimerMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 1
  }
  return Math.min(Math.floor(ms), MAX_TIMER_MS)
}
