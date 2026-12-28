import type { API, Logging } from 'homebridge'

import type { devicesConfig, ResideoPlatformConfig } from './settings.js'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ResideoPlatform } from './Platform.HAP.js'

describe('resideoPlatform', () => {
  let platform: ResideoPlatform
  let log: Logging
  let config: ResideoPlatformConfig
  let api: API

  beforeEach(() => {
    log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Logging

    config = {
      platform: 'Resideo',
      name: 'Test Platform',
      credentials: {
        accessToken: 'testAccessToken',
        consumerKey: 'testConsumerKey',
        consumerSecret: 'testConsumerSecret',
        refreshToken: 'testRefreshToken',
      },
      options: {
        refreshRate: 120,
        pushRate: 0.1,
        devices: [],
      },
    }

    api = {
      hap: {
        uuid: {
          generate: vi.fn().mockReturnValue('test-uuid'),
        },
      },
      platformAccessory: vi.fn().mockImplementation((name, uuid) => ({
        displayName: name,
        UUID: uuid,
        context: {},
      })),
      user: {
        configPath: vi.fn().mockReturnValue('/path/to/config.json'),
      },
      on: vi.fn(),
      updatePlatformAccessories: vi.fn(),
    } as unknown as API

    platform = new ResideoPlatform(log, config, api)
  })

  it('should initialize platform with given config', () => {
    expect(platform.config.name).toBe('Test Platform')
    expect(platform.config.credentials?.accessToken).toBe('testAccessToken')
  })

  it('should verify config correctly', () => {
    expect(() => platform.verifyConfig()).not.toThrow()
  })

  // Resideo names the class of every device itself. Entries added from the
  // Devices tab came without one, and that stopped the whole plugin starting
  it('should start when a device in the config has no device class', () => {
    config.options!.devices = [
      { deviceID: 'LCC-1', configDeviceName: 'Hallway' } as devicesConfig,
    ]
    api.on = vi.fn()

    platform = new ResideoPlatform(log, config, api)

    expect(api.on).toHaveBeenCalledWith('didFinishLaunching', expect.any(Function))
  })

  it('should throw error if refresh rate is less than 30', () => {
    if (platform.config.options) {
      platform.config.options.refreshRate = 20
    }
    expect(() => platform.verifyConfig()).toThrow('Refresh Rate must be above 30 seconds.')
  })

  it('should refresh access token', async () => {
    vi.spyOn(platform.httpClient, 'post').mockResolvedValue({
      data: {
        access_token: 'newAccessToken',
        refresh_token: 'newRefreshToken',
      },
      status: 200,
      headers: {},
    })

    await platform.refreshAccessToken()

    expect(platform.config.credentials?.accessToken).toBe('newAccessToken')
    expect(platform.config.credentials?.refreshToken).toBe('newRefreshToken')
  })

  it('should not write the tokens to the log', async () => {
    vi.spyOn(platform.httpClient, 'post').mockResolvedValue({
      data: {
        access_token: 'newAccessToken',
        refresh_token: 'newRefreshToken',
      },
      status: 200,
      headers: {},
    })

    await platform.refreshAccessToken()

    const logged = JSON.stringify([
      log.info,
      log.warn,
      log.error,
      log.debug,
    ].flatMap(level => vi.mocked(level).mock.calls))
    expect(logged).not.toMatch(/newAccessToken|newRefreshToken|testRefreshToken|testConsumer/)
  })

  it('should discover locations', async () => {
    const mockLocations = [
      { locationID: '1', name: 'Location 1', devices: [] },
    ]
    vi.spyOn(platform.httpClient, 'get').mockResolvedValue({ data: mockLocations, status: 200, headers: {} })

    const locations = await platform.discoverlocations()

    expect(locations).toEqual(mockLocations)
  })

  it('should handle error during location discovery', async () => {
    vi.spyOn(platform.httpClient, 'get').mockRejectedValue(new Error('Network Error'))

    await expect(platform.discoverlocations()).rejects.toThrow('Network Error')
  })
})
