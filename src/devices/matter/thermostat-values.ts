/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * thermostat-values.ts: homebridge-resideo.
 */
import type { ConvertUnitsOption, payload, resideoDevice } from '../../settings.js'
import type { Device } from './device.js'

import { toFahrenheit, toMatterTemperature, unitNameWithOverride } from '../../utils.js'

/** Matter's own limits, for a thermostat that does not say what its limits are */
const DEFAULT_LIMITS = {
  minHeat: 700,
  maxHeat: 3000,
  minCool: 1600,
  maxCool: 3200,
}

/** The largest gap between heating and cooling Matter can hold, in tenths of a degree */
const MAX_DEAD_BAND = 127

export interface Features {
  heat: boolean
  cool: boolean
  auto: boolean
}

export interface Limits {
  minHeat: number
  maxHeat: number
  minCool: number
  maxCool: number
  /** The smallest gap between heating and cooling, in tenths of a degree */
  deadBand: number
}

export interface Setpoints {
  heat: number
  cool: number
}

/** What a controller asked for. Temperatures are in hundredths of a degree Celsius. */
export interface ThermostatChange {
  mode: string
  heat: number
  cool: number
}

/** 1 when the thermostat gives its temperatures in Fahrenheit, 0 for Celsius */
export function temperatureUnit(device: Pick<resideoDevice, 'units'>): number {
  return device.units === 'Celsius'
    ? 0
    : 1
}

export function thermostatFeatures(device: Device): Features {
  const modes = device.allowedModes ?? []
  const heat = modes.includes('Heat')
  const cool = modes.includes('Cool')
  const both = heat === cool // both, or a thermostat that does not say
  return {
    heat: heat || both,
    cool: cool || both,
    auto: both && (modes.includes('Auto') || device.thermostat?.show_auto === true),
  }
}

export function thermostatLimits(device: Device, auto: boolean, convertUnits?: ConvertUnitsOption): Limits {
  const unit = temperatureUnit(device)
  const range = (min: number | undefined, max: number | undefined, fallback: [number, number]) =>
    typeof min === 'number' && typeof max === 'number' && min < max
      ? [
          toMatterTemperature(min, unit, convertUnits),
          toMatterTemperature(max, unit, convertUnits),
        ]
      : fallback
  let [minHeat, maxHeat] = range(device.minHeatSetpoint, device.maxHeatSetpoint, [DEFAULT_LIMITS.minHeat, DEFAULT_LIMITS.maxHeat])
  let [minCool, maxCool] = range(device.minCoolSetpoint, device.maxCoolSetpoint, [DEFAULT_LIMITS.minCool, DEFAULT_LIMITS.maxCool])

  // A gap is a difference, so only its size changes from Fahrenheit to Celsius
  const gap = Math.max(device.deadband ?? 0, 0) * (toMatterTemperature(1, unit, convertUnits) - toMatterTemperature(0, unit, convertUnits)) / 100
  const deadBand = Math.min(Math.floor(gap * 10), MAX_DEAD_BAND)

  // With an auto mode Matter wants the same gap between the limits too. Without
  // it the thermostat registers, but every change of temperature then fails.
  if (auto) {
    minCool = Math.max(minCool, minHeat + deadBand * 10)
    maxHeat = Math.min(maxHeat, maxCool - deadBand * 10)
  }
  return {
    minHeat,
    maxHeat,
    minCool,
    maxCool,
    deadBand,
  }
}

/**
 * The temperatures to show, kept within what Matter allows. When they are too
 * close together, the one the thermostat is not using moves.
 */
export function thermostatSetpoints(device: Device, limits: Limits, auto: boolean, convertUnits?: ConvertUnitsOption): Setpoints {
  const unit = temperatureUnit(device)
  const { heatSetpoint, coolSetpoint, mode } = device.changeableValues ?? {}
  const within = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)
  const read = (value: number | undefined, fallback: number) => value && value > 0
    ? toMatterTemperature(value, unit, convertUnits)
    : fallback
  let heat = within(read(heatSetpoint, 2000), limits.minHeat, limits.maxHeat)
  let cool = within(read(coolSetpoint, 2400), limits.minCool, limits.maxCool)

  // The limits are at least the gap apart, so the one that moves always fits
  const gap = limits.deadBand * 10
  if (auto && cool - heat < gap) {
    if (mode === 'Heat' || mode === 'EmergencyHeat') {
      cool = heat + gap
    } else {
      heat = cool - gap
    }
  }
  return { heat, cool }
}

/**
 * The request that makes the change, with the same rules per model as the
 * HomeKit version. What did not change is sent back as Resideo gave it.
 */
export function thermostatPayload(device: Device, change: Partial<ThermostatChange>, convertUnits?: ConvertUnitsOption): payload {
  const { deviceModel, changeableValues } = device
  const unit = temperatureUnit(device)
  const toResideo = (value: number | undefined, current: number | undefined) => {
    if (value === undefined) {
      return current
    }
    // Resideo takes whole degrees Fahrenheit, or half degrees Celsius
    return convertUnits === 'fahrenheit' || (convertUnits !== 'celsius' && unit === 1)
      ? toFahrenheit(value / 100, 1)
      : Math.round(value / 50) / 2
  }
  const mode = change.mode ?? changeableValues?.mode
  const heatSetpoint = toResideo(change.heat, changeableValues?.heatSetpoint)
  const coolSetpoint = toResideo(change.cool, changeableValues?.coolSetpoint)
  const hold = { thermostatSetpointStatus: device.thermostat?.thermostatSetpointStatus || 'PermanentHold' }

  if (deviceModel === 'Unknown') {
    return {
      ...hold,
      thermostatSetpoint: mode === 'Heat'
        ? heatSetpoint
        : coolSetpoint,
      unit: unitNameWithOverride(device.units, convertUnits),
    }
  }

  // A Round or D6 turns its auto mode on with this switch
  const switchesAuto = deviceModel === 'Round' || deviceModel === 'D6'
  return {
    mode,
    ...(deviceModel === 'Round'
      ? {}
      : hold),
    autoChangeoverActive: switchesAuto && mode === 'Auto'
      ? true
      : changeableValues?.autoChangeoverActive,
    heatSetpoint,
    coolSetpoint,
  }
}
