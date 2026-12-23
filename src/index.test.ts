import type { API, PlatformAccessory } from 'homebridge'

import { describe, expect, it, vi } from 'vitest'

import registerPlatform from './index.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'

// The device itself is not under test, only which accessories the platform
// keeps, so a stand-in saves building a full HomeKit accessory
vi.mock('./devices/leaksensors.js', () => ({ LeakSensor: class {} }))

describe('index.ts', () => {
  it('should register the platform with homebridge', () => {
    const apiMock: API = {
      registerPlatform: vi.fn(),
    } as unknown as API

    registerPlatform(apiMock)

    expect(apiMock.registerPlatform).toHaveBeenCalledWith(PLUGIN_NAME, PLATFORM_NAME, expect.any(Function))
  })

  // Matter mode was picked by default whenever the bridge had Matter on. It
  // removed every cached HomeKit accessory, then failed to add any Matter one
  it('keeps the HomeKit accessories when the bridge has Matter turned on', async () => {
    const listeners: Record<string, () => Promise<void>> = {}
    const api = {
      registerPlatform: vi.fn(),
      hap: {
        uuid: {
          generate: (id: string) => id,
        },
      },
      on: (event: string, listener: () => Promise<void>) => {
        listeners[event] = listener
      },
      updatePlatformAccessories: vi.fn(),
      unregisterPlatformAccessories: vi.fn(),
      isMatterAvailable: () => true,
      isMatterEnabled: () => true,
      matter: {
        uuid: {
          generate: (id: string) => id,
        },
        registerPlatformAccessories: vi.fn(),
        updatePlatformAccessories: vi.fn(),
      },
    }
    registerPlatform(api as unknown as API)
    const Platform = api.registerPlatform.mock.calls[0][2]
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }
    const platform = new Platform(log, {
      platform: 'Resideo',
      name: 'Resideo',
      credentials: { consumerKey: 'key', consumerSecret: 'secret', refreshToken: 'refresh' },
      options: { preferMatter: true, enableMatter: true },
    }, api)
    vi.spyOn(platform.httpClient, 'post').mockResolvedValue({
      data: { access_token: 'access', refresh_token: 'refresh' },
    })
    vi.spyOn(platform.httpClient, 'get').mockResolvedValue({
      data: [
        {
          locationID: 1,
          name: 'Home',
          devices: [
            { deviceID: 'leak-1', deviceClass: 'LeakDetector', userDefinedDeviceName: 'Bathroom' },
          ],
        },
      ],
    })
    const cached = { UUID: 'leak-1-LeakDetector', displayName: 'Bathroom', context: {} } as unknown as PlatformAccessory
    platform.configureAccessory(cached)

    try {
      await listeners.didFinishLaunching()
      await vi.waitFor(() => expect(api.updatePlatformAccessories).toHaveBeenCalledWith([cached]))

      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
      expect(platform.accessories).toEqual([cached])
    } finally {
      await listeners.shutdown()
    }
  })
})
