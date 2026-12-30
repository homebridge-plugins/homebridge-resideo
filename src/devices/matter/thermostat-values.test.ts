import type { Device } from './device.js'

import { describe, expect, it } from 'vitest'

import { thermostatFeatures, thermostatLimits, thermostatPayload, thermostatSetpoints } from './thermostat-values.js'

function device(overrides: Record<string, unknown> = {}): Device {
  return {
    deviceModel: 'T5-T6',
    units: 'Fahrenheit',
    allowedModes: ['Heat', 'Off', 'Cool', 'Auto'],
    deadband: 3,
    minHeatSetpoint: 50,
    maxHeatSetpoint: 90,
    minCoolSetpoint: 50,
    maxCoolSetpoint: 90,
    changeableValues: {
      mode: 'Heat',
      autoChangeoverActive: false,
      heatSetpoint: 68,
      coolSetpoint: 76,
      heatCoolMode: 'Heat',
    },
    ...overrides,
  } as unknown as Device
}

const celsius = {
  units: 'Celsius',
  deadband: 1.5,
  minHeatSetpoint: 10,
  maxHeatSetpoint: 32,
  minCoolSetpoint: 10,
  maxCoolSetpoint: 32,
  changeableValues: {
    mode: 'Heat',
    heatSetpoint: 20,
    coolSetpoint: 24.5,
    heatCoolMode: 'Heat',
  },
}

describe('thermostatFeatures', () => {
  it.each([
    [
      ['Heat', 'Off', 'Cool', 'Auto'],
      { heat: true, cool: true, auto: true },
    ],
    [
      ['Heat', 'Off', 'Cool'],
      { heat: true, cool: true, auto: false },
    ],
    [
      ['Heat', 'Off'],
      { heat: true, cool: false, auto: false },
    ],
    [
      ['Cool', 'Off'],
      { heat: false, cool: true, auto: false },
    ],
    [
      undefined,
      { heat: true, cool: true, auto: false },
    ],
  ])('reads %j', (allowedModes, features) => {
    expect(thermostatFeatures(device({ allowedModes }))).toEqual(features)
  })

  it('has an auto mode when the settings ask for it', () => {
    expect(thermostatFeatures(device({
      allowedModes: ['Heat', 'Cool'],
      thermostat: { show_auto: true },
    })).auto).toBe(true)
  })
})

describe('thermostatLimits', () => {
  // Without this gap Matter fails every change of temperature
  it.each([
    [
      'Fahrenheit',
      device(),
    ],
    [
      'Celsius',
      device(celsius),
    ],
    [
      'no',
      device({ minHeatSetpoint: undefined, minCoolSetpoint: undefined }),
    ],
  ])('keeps the limits as far apart as the temperatures, with %s limits', (_name, thermostat) => {
    const limits = thermostatLimits(thermostat, true)

    expect(limits.deadBand).toBeGreaterThan(0)
    expect(limits.minCool - limits.minHeat).toBeGreaterThanOrEqual(limits.deadBand * 10)
    expect(limits.maxCool - limits.maxHeat).toBeGreaterThanOrEqual(limits.deadBand * 10)
  })

  it('leaves the limits alone without an auto mode', () => {
    expect(thermostatLimits(device(), false)).toMatchObject({
      minHeat: 1000,
      maxHeat: 3222,
      minCool: 1000,
      maxCool: 3222,
    })
  })
})

describe('thermostatSetpoints', () => {
  it('fits every pair of temperatures the thermostat itself allows', () => {
    const limits = thermostatLimits(device(), true)
    for (let heatSetpoint = 50; heatSetpoint <= 87; heatSetpoint += 1) {
      const changeableValues = { mode: 'Auto', heatSetpoint, coolSetpoint: heatSetpoint + 3 }
      const { heat, cool } = thermostatSetpoints(device({ changeableValues }), limits, true)

      // Shown as they are, so not moved to make them fit
      expect(Math.round(heat / 100 * 9 / 5 + 32)).toBe(heatSetpoint)
      expect(Math.round(cool / 100 * 9 / 5 + 32)).toBe(heatSetpoint + 3)
    }
  })

  it('moves the temperature which is not in use', () => {
    const limits = thermostatLimits(device(celsius), true)
    const show = (mode: string) => thermostatSetpoints(
      device({
        ...celsius,
        changeableValues: { mode, heatSetpoint: 22, coolSetpoint: 22 },
      }),
      limits,
      true,
    )

    expect(show('Heat')).toEqual({ heat: 2200, cool: 2350 })
    expect(show('Cool')).toEqual({ heat: 2050, cool: 2200 })
  })
})

describe('thermostatPayload', () => {
  it('sends the temperature that did not change as Resideo gave it', () => {
    expect(thermostatPayload(device(), { heat: 2111 })).toEqual({
      mode: 'Heat',
      thermostatSetpointStatus: 'PermanentHold',
      autoChangeoverActive: false,
      heatSetpoint: 70,
      coolSetpoint: 76,
    })
  })

  it('sends half degrees to a Celsius thermostat', () => {
    expect(thermostatPayload(device(celsius), { heat: 2130 })).toMatchObject({ heatSetpoint: 21.5, coolSetpoint: 24.5 })
  })

  it('sends the unit that the settings force, whatever the thermostat says', () => {
    expect(thermostatPayload(device(celsius), { heat: 2111 }, 'fahrenheit')).toMatchObject({ heatSetpoint: 70 })
    expect(thermostatPayload(device(), { heat: 2130 }, 'celsius')).toMatchObject({ heatSetpoint: 21.5 })
    expect(thermostatPayload(device(), { heat: 2111 }, 'auto')).toMatchObject({ heatSetpoint: 70 })
    expect(thermostatPayload(device({ ...celsius, deviceModel: 'Unknown' }), { heat: 2111 }, 'fahrenheit'))
      .toMatchObject({ thermostatSetpoint: 70, unit: 'Fahrenheit' })
  })

  it('uses the hold from the settings', () => {
    expect(thermostatPayload(device({
      thermostat: { thermostatSetpointStatus: 'TemporaryHold' },
    }), { mode: 'Cool' }))
      .toMatchObject({ mode: 'Cool', thermostatSetpointStatus: 'TemporaryHold' })
  })

  it('turns on the auto switch of a Round, which has no hold', () => {
    const payload = thermostatPayload(device({ deviceModel: 'Round' }), { mode: 'Auto' })

    expect(payload.autoChangeoverActive).toBe(true)
    expect(payload).not.toHaveProperty('thermostatSetpointStatus')
  })

  it('sends one temperature to an unknown model', () => {
    expect(thermostatPayload(device({ deviceModel: 'Unknown' }), { heat: 2111 })).toEqual({
      thermostatSetpointStatus: 'PermanentHold',
      thermostatSetpoint: 70,
      unit: 'Fahrenheit',
    })
  })
})
