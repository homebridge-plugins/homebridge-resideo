import type { CharacteristicValue } from 'homebridge'

import { HomeKitModes } from '../utils.js'

/** What a controller can change on a thermostat, by its name in HomeKit */
export interface ThermostatValues {
  TargetHeatingCoolingState: CharacteristicValue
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
