import type { CharacteristicValue } from 'homebridge'

import type { devicesConfig, resideoDevice } from '../settings.js'

import { HomeKitModes } from '../utils.js'

/** What a controller can change on a thermostat, by its name in HomeKit */
export interface ThermostatValues {
  /** Undefined when it is not known */
  TargetHeatingCoolingState?: CharacteristicValue
  TargetTemperature: CharacteristicValue
  HeatingThresholdTemperature: CharacteristicValue
  CoolingThresholdTemperature: CharacteristicValue
}

/**
 * What the thermostat has once this change is made. Resideo only knows a
 * temperature for heating and one for cooling, so the target temperature is the
 * one of these which belongs to the mode.
 */
export function withChange(shown: ThermostatValues, wanted: Partial<ThermostatValues>): ThermostatValues {
  const mode = wanted.TargetHeatingCoolingState ?? shown.TargetHeatingCoolingState
  const isHeat = mode === HomeKitModes.Heat
  const isCool = mode === HomeKitModes.Cool
  const heat = (isHeat ? wanted.TargetTemperature : wanted.HeatingThresholdTemperature) ?? shown.HeatingThresholdTemperature
  const cool = (isCool ? wanted.TargetTemperature : wanted.CoolingThresholdTemperature) ?? shown.CoolingThresholdTemperature
  return {
    TargetHeatingCoolingState: mode,
    TargetTemperature: isHeat ? heat : cool,
    HeatingThresholdTemperature: heat,
    CoolingThresholdTemperature: cool,
  }
}

/**
 * The mode to show in HomeKit. HomeKit goes on showing the last one when it gets
 * a mode it does not have, so a thermostat could say that it is off while it
 * heats. For such a mode this is what the thermostat is doing.
 */
export function shownMode({ allowedModes, changeableValues, operationStatus, thermostat }: resideoDevice & devicesConfig): number | undefined {
  const { mode, heatCoolMode } = changeableValues!
  switch (mode) {
    case 'Off':
    case 'Heat':
    case 'Cool':
      return HomeKitModes[mode]
    case 'EmergencyHeat':
      return HomeKitModes.Heat
    case 'Auto': {
      if (!allowedModes?.length || allowedModes.includes('Auto') || thermostat?.show_auto) {
        return HomeKitModes.Auto
      }
      const isCooling = operationStatus?.mode === 'Cool' || heatCoolMode === 'Cool'
      return isCooling && allowedModes.includes('Cool')
        ? HomeKitModes.Cool
        : HomeKitModes.Heat
    }
  }
  switch (operationStatus?.mode) {
    case 'Heat':
      return HomeKitModes.Heat
    case 'Cool':
      return HomeKitModes.Cool
  }
  return undefined
}
