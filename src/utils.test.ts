import { describe, expect, it } from 'vitest'

import { toCelsius, toCelsiusWithOverride } from './utils.js'

describe('toCelsius', () => {
  it('should return the same value if the unit is 0 (Celsius)', () => {
    expect(toCelsius(25, 0)).toBe(25)
  })

  it('should convert Fahrenheit to Celsius correctly', () => {
    expect(toCelsius(32, 1)).toBe(0) // 32°F is 0°C
    expect(toCelsius(68, 1)).toBe(20) // 68°F is 20°C
    expect(toCelsius(100, 1)).toBe(38) // 100°F rounds to 38°C
  })

  it('should round to the nearest 0.5 degree', () => {
    expect(toCelsius(33, 1)).toBe(0.5) // 33°F is 0.5°C
    expect(toCelsius(34, 1)).toBe(1) // 34°F is 1°C
  })
})

describe('toCelsiusWithOverride', () => {
  it('should keep default conversion when no override is set', () => {
    expect(toCelsiusWithOverride(25, 0)).toBe(25)
    expect(toCelsiusWithOverride(68, 1)).toBe(20)
  })

  it('should force Fahrenheit conversion when configured', () => {
    expect(toCelsiusWithOverride(68, 0, 'fahrenheit')).toBe(20)
    expect(toCelsiusWithOverride(75, 0, 'fahrenheit')).toBe(24)
  })

  it('should force Celsius passthrough when configured', () => {
    expect(toCelsiusWithOverride(20, 1, 'celsius')).toBe(20)
    expect(toCelsiusWithOverride(25, 0, 'celsius')).toBe(25)
  })

  it('treats the automatic choice the same as no override', () => {
    // 'auto' is what the config UI saves for "Automatic" - it must use the
    // unit the thermostat reports, exactly as an empty or missing value does.
    for (const [value, unit] of [
      [25, 0],
      [68, 1],
    ]) {
      expect(toCelsiusWithOverride(value, unit, 'auto')).toBe(toCelsiusWithOverride(value, unit))
      expect(toCelsiusWithOverride(value, unit, '')).toBe(toCelsiusWithOverride(value, unit))
    }
  })
})
