/* eslint-disable antfu/no-import-dist, antfu/no-import-node-modules-by-path --
 * Homebridge's package has no other way to its own Matter code, which is what
 * these tests run the devices through */
import type { API, MatterAccessory, PlatformAccessory } from 'homebridge'

import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Filesystem } from '@matter/general'
import { Endpoint, Environment, ServerNode } from '@matter/main'
import { AggregatorEndpoint } from '@matter/main/endpoints'
import { NodeJsFilesystem } from '@matter/nodejs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { BehaviorRegistry, RegistryManager } from '../node_modules/homebridge/dist/matter/behaviors/index.js'
import { AccessoryManager } from '../node_modules/homebridge/dist/matter/server/AccessoryManager.js'
import { StateManager } from '../node_modules/homebridge/dist/matter/server/StateManager.js'
import { clusterNames, deviceRequirements, deviceTypes } from '../node_modules/homebridge/dist/matter/types.js'
import registerPlatform from './index.js'
import { ResideoPlatform } from './Platform.HAP.js'
import { ResideoMatterPlatform } from './Platform.Matter.js'

// Every device goes through Homebridge's own Matter code onto a real matter.js
// node which never goes online. A stand-in would accept states Matter refuses.

const leak = {
  deviceID: 'leak-1',
  deviceClass: 'LeakDetector',
  deviceType: 'Water Leak Detector',
  userDefinedDeviceName: 'Bathroom',
  waterPresent: false,
  batteryRemaining: 80,
  currentSensorReadings: { temperature: 21.5, humidity: 48 },
}

const valve = {
  deviceID: 'valve-1',
  deviceClass: 'ShutoffValve',
  deviceType: 'L5',
  userDefinedDeviceName: 'Main Valve',
  actuatorValve: { valveStatus: 'Open' },
}

const thermostat = {
  deviceID: 'LCC-1',
  deviceClass: 'Thermostat',
  deviceType: 'Thermostat',
  deviceModel: 'T5-T6',
  userDefinedDeviceName: 'Hallway',
  units: 'Fahrenheit',
  indoorTemperature: 70,
  indoorHumidity: 45,
  allowedModes: ['Heat', 'Off', 'Cool', 'Auto'],
  deadband: 3,
  minHeatSetpoint: 50,
  maxHeatSetpoint: 90,
  minCoolSetpoint: 50,
  maxCoolSetpoint: 90,
  changeableValues: {
    mode: 'Heat',
    autoChangeoverActive: true,
    heatSetpoint: 68,
    coolSetpoint: 76,
    heatCoolMode: 'Heat',
  },
  operationStatus: { mode: 'Heat' },
  settings: {
    fan: {
      allowedModes: ['On', 'Auto', 'Circulate'],
      changeableValues: { mode: 'Auto' },
      fanRunning: false,
    },
  },
}

const t9 = {
  ...thermostat,
  deviceID: 'LCC-9',
  deviceModel: 'T9-T10',
  userDefinedDeviceName: 'Lounge',
  groups: [
    { id: 0 },
  ],
  inBuiltSensorState: { roomId: 0, roomName: 'Lounge' },
}

const bedroom = {
  accessoryId: 1,
  accessoryAttribute: {
    type: 'IndoorAirSensor',
    name: 'Bedroom',
    model: '4352',
    serialNumber: 'S1',
    softwareRevision: '1.0',
  },
  accessoryValue: {
    indoorTemperature: 66,
    indoorHumidity: 51,
    occupancyDet: true,
    batteryStatus: 'Ok',
  },
}

let storageRoot: string
let node: ServerNode
let nodeCount = 0
let live: Map<string, any>
let states: StateManager
let deps: any
let shutdown: (() => Promise<void> | void)[]

beforeAll(() => {
  storageRoot = mkdtempSync(join(tmpdir(), 'resideo-matter-'))
  Environment.default.vars.set('log.level', 'fatal')
})

beforeEach(async () => {
  shutdown = []
  const id = `resideo-${process.pid}-${nodeCount++}`
  // Its own folder, or matter.js keeps the node in the home directory
  const environment = new Environment(id, Environment.default)
  environment.set(Filesystem, new NodeJsFilesystem(join(storageRoot, id)))
  node = await ServerNode.create({
    id,
    environment,
    network: { port: 0 },
  } as any)
  const aggregator = new Endpoint(AggregatorEndpoint, { id: 'aggregator' })
  await node.add(aggregator)
  // A bridge is online before its plugins start, and a thermostat only takes the
  // room temperature on a node that is
  vi.spyOn(node.lifecycle, 'isOnline', 'get').mockReturnValue(true)
  live = new Map()
  states = new StateManager(live, new EventEmitter(), () => false)
  deps = {
    config: {},
    accessories: live,
    behaviorRegistry: new BehaviorRegistry(live),
    registryManager: new RegistryManager(),
    accessoryCache: null,
    getServerNode: () => node,
    getAggregator: () => aggregator,
    getIsRunning: () => false,
    getMonitoringEnabled: () => false,
    isCommissioned: () => false,
  }
})

afterEach(async () => {
  for (const stop of shutdown) {
    await stop()
  }
  await node.close()
  vi.restoreAllMocks()
})

afterAll(() => {
  rmSync(storageRoot, { recursive: true, force: true })
})

interface StartOptions {
  devices?: Record<string, any>[]
  options?: Record<string, unknown>
  homeKit?: string[]
  /** The serial numbers Homebridge has stored with the HomeKit accessories */
  owners?: Record<string, string>
  matterCache?: string[]
  version?: boolean
  matterOn?: boolean
  refuse?: (accessory: MatterAccessory) => boolean
  /** False to change something first, and then call `launch` */
  launchNow?: boolean
}

/** Start the plugin with these devices in the Resideo account */
async function start({ devices = [], options = {}, homeKit = [], owners = {}, matterCache = [], version = true, matterOn = true, refuse = () => false, launchNow = true }: StartOptions) {
  const manager = new AccessoryManager()
  const listeners: Record<string, (() => Promise<void> | void)[]> = {}
  const uuid = {
    generate: (id: string) => id,
  }
  const api = {
    registerPlatform: vi.fn(),
    hap: {
      uuid,
      Service: { AccessoryInformation: {} },
      Characteristic: { ConfiguredName: {}, Name: {} },
    },
    on: (event: string, listener: () => Promise<void>) => {
      listeners[event] = [
        ...listeners[event] ?? [],
        listener,
      ]
    },
    updatePlatformAccessories: vi.fn(),
    unregisterPlatformAccessories: vi.fn(),
    versionGreaterOrEqual: () => version,
    isMatterAvailable: () => true,
    isMatterEnabled: () => matterOn,
    matter: {
      uuid,
      deviceTypes,
      deviceRequirements,
      clusterNames,
      // Homebridge skips an accessory Matter refuses, and does not throw
      registerPlatformAccessories: vi.fn(async (plugin: string, platform: string, accessories: MatterAccessory[]) => {
        for (const accessory of accessories) {
          if (!refuse(accessory)) {
            await manager.registerAccessory(plugin, platform, accessory, deps).catch(() => {})
          }
        }
      }),
      unregisterPlatformAccessories: vi.fn(async () => {}),
      updateAccessoryState: (...args: Parameters<StateManager['updateAccessoryState']>) => states.updateAccessoryState(...args),
      getAccessoryState: async (...args: Parameters<StateManager['getAccessoryState']>) => states.getAccessoryState(...args),
    },
  }
  registerPlatform(api as unknown as API)
  const Platform = api.registerPlatform.mock.calls[0][2]
  const log = {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }
  const platform = new Platform(log, {
    platform: 'Resideo',
    name: 'Resideo',
    credentials: { consumerKey: 'key', consumerSecret: 'secret', refreshToken: 'refresh' },
    options: { pushRate: 0.01, ...options },
  }, api)
  shutdown.push(async () => {
    for (const listener of listeners.shutdown) {
      await listener()
    }
  })

  const post = vi.spyOn(platform.httpClient, 'post').mockImplementation(async (url: any) => ({
    data: String(url).includes('token')
      ? { access_token: 'access', refresh_token: 'refresh' }
      : {},
  }))
  const put = vi.spyOn(platform.httpClient, 'put').mockResolvedValue({ data: {} } as any)
  const answers: Record<string, unknown> = {
    '/locations': [
      { locationID: 1, name: 'Home', devices },
    ],
    '/rooms': {
      rooms: [
        {
          id: 5,
          accessories: [
            structuredClone(bedroom),
          ],
        },
      ],
    },
    '/fan': {
      changeableValues: { mode: 'Auto' },
    },
    '/priority': {
      currentPriority: {
        priorityType: 'PickARoom',
        selectedRooms: [0],
      },
    },
  }
  const get = vi.spyOn(platform.httpClient, 'get').mockImplementation(async (url: any) => {
    const path = Object.keys(answers).find(end => String(url).endsWith(end))
    if (path) {
      return { data: answers[path] }
    }
    const device = devices.find(({ deviceID }) => String(url).endsWith(deviceID))
    return {
      data: { ...device },
    }
  })

  for (const id of homeKit) {
    platform.configureAccessory({
      UUID: id,
      displayName: id,
      context: { deviceID: owners[id] },
      services: [],
    } as unknown as PlatformAccessory)
  }
  for (const id of matterCache) {
    platform.configureMatterAccessory({ UUID: id, displayName: id } as MatterAccessory)
  }
  // Which device goes to HomeKit is what counts here, not the HomeKit accessory
  const homeKitDevices: string[] = []
  const base = Object.getPrototypeOf(Object.getPrototypeOf(platform))
  if (base.createLeak) {
    for (const name of ['createLeak', 'createValve', 'createThermostat']) {
      vi.spyOn(base, name).mockImplementation(async (...args: unknown[]) => {
        homeKitDevices.push((args[1] as { deviceID: string }).deviceID)
      })
    }
  }

  const launch = async () => {
    for (const listener of listeners.didFinishLaunching) {
      await listener()
    }
  }
  if (launchNow) {
    await launch()
  }
  return {
    launch,
    api,
    platform,
    log,
    get,
    put,
    post,
    homeKitDevices,
    answers,
    sent: () => post.mock.calls.filter(([url]) => !String(url).includes('token')).map(([url, body]) => [String(url).split('/devices')[1], body]),
  }
}

const until = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 3000 })

const stateOf = (id: string, cluster: string, part?: string) => states.getAccessoryState(id, cluster, part) as Record<string, any>

function endpointOf(id: string, part?: string): Endpoint {
  const accessory = live.get(id)
  return part
    ? accessory._parts.find((candidate: { id: string }) => candidate.id === part).endpoint
    : accessory.endpoint
}

/** What a controller does when it changes a setting */
const write = (id: string, part: string | undefined, patch: object) => endpointOf(id, part).set(patch as never)

const started = (platform: any, id: string) => until(() => expect(platform.matterDevices.has(id)).toBe(true))

describe('leak detector', () => {
  const id = 'leak-1-LeakDetector'

  it('shows the leak, temperature, humidity and battery', async () => {
    const { platform } = await start({
      devices: [leak],
    })
    await started(platform, id)

    expect(stateOf(id, 'booleanState', 'leak').stateValue).toBe(false)
    expect(stateOf(id, 'temperatureMeasurement', 'temperature').measuredValue).toBe(2150)
    expect(stateOf(id, 'relativeHumidityMeasurement', 'humidity').measuredValue).toBe(4800)
    expect(stateOf(id, 'powerSource')).toMatchObject({ batPercentRemaining: 160, batChargeLevel: 0 })
  })

  it('shows a leak Resideo reports later', async () => {
    const device = { ...leak }
    const { platform } = await start({
      devices: [device],
    })
    await started(platform, id)

    device.waterPresent = true
    await platform.matterDevices.get(id).refresh()

    await until(() => expect(stateOf(id, 'booleanState', 'leak').stateValue).toBe(true))
  })

  it('cannot be reached while Resideo does not say whether there is a leak', async () => {
    const device: Record<string, unknown> = { ...leak }
    const { platform, get } = await start({
      devices: [device],
    })
    await started(platform, id)
    const reachable = () => stateOf(id, 'bridgedDeviceBasicInformation').reachable
    const isLeaking = () => stateOf(id, 'booleanState', 'leak').stateValue
    const refresh = () => platform.matterDevices.get(id).refresh()

    device.waterPresent = true
    await refresh()
    await until(() => expect(isLeaking()).toBe(true))
    expect(reachable()).toBe(true)

    const { waterPresent, ...unknown } = leak
    get.mockResolvedValue({ data: unknown })
    await refresh()
    expect(reachable()).toBe(false)
    // The leak is not over as far as anybody knows
    expect(isLeaking()).toBe(true)

    get.mockResolvedValue({
      data: { ...unknown, waterPresent },
    })
    await refresh()
    expect(reachable()).toBe(true)
    await until(() => expect(isLeaking()).toBe(false))
  })

  it('cannot be reached at the start when the leak is not known, and asks for it at once', async () => {
    const { waterPresent, ...unknown } = leak
    const { platform, get } = await start({
      devices: [unknown],
    })
    await started(platform, id)
    const reachable = () => stateOf(id, 'bridgedDeviceBasicInformation').reachable
    await until(() => expect(reachable()).toBe(false))
    await until(() => expect(get).toHaveBeenCalledWith(expect.stringContaining('/waterLeakDetectors/leak-1'), expect.anything()))

    get.mockResolvedValue({
      data: { ...unknown, waterPresent },
    })
    // The first request can still be on its way, and then this one does nothing
    await until(async () => {
      await platform.matterDevices.get(id).refresh()
      expect(reachable()).toBe(true)
    })
  })

  it('cannot be reached after three failed status requests in a row, until Resideo is back', async () => {
    const { platform, get } = await start({
      devices: [leak],
    })
    await started(platform, id)
    const reachable = () => stateOf(id, 'bridgedDeviceBasicInformation').reachable
    const device = platform.matterDevices.get(id)
    const answer = get.getMockImplementation()!
    expect(reachable()).toBe(true)

    get.mockRejectedValue(new Error('connect ECONNREFUSED'))
    await device.refresh()
    await device.refresh()
    expect(reachable()).toBe(true)

    await device.refresh()
    expect(reachable()).toBe(false)

    get.mockImplementation(answer)
    await device.refresh()
    expect(reachable()).toBe(true)
  })

  it('cannot be reached after a restart, until Resideo has answered', async () => {
    const first = await start({
      devices: [leak],
    })
    await started(first.platform, id)
    const reachable = () => stateOf(id, 'bridgedDeviceBasicInformation').reachable
    expect(reachable()).toBe(true)

    // Homebridge restores the accessory by itself, and always as reachable
    live.get(id)._restoredFromCache = true
    const { platform, get, launch } = await start({
      devices: [leak],
      matterCache: [id],
      launchNow: false,
    })
    const answer = get.getMockImplementation()!
    get.mockRejectedValue(new Error('connect ECONNREFUSED'))
    const launched = launch()
    await until(() => expect(reachable()).toBe(false))
    await launched
    expect(reachable()).toBe(false)

    get.mockImplementation(answer)
    await platform.findDevices()
    await started(platform, id)
    await until(() => expect(reachable()).toBe(true))
  })

  it('leaves out what is hidden in the settings', async () => {
    const { platform } = await start({
      devices: [leak],
      options: {
        devices: [
          {
            deviceID: 'leak-1',
            leaksensor: { hide_temperature: true, hide_humidity: true },
          },
        ],
      },
    })
    await started(platform, id)

    // One thing left to show, so it is the accessory itself
    expect(live.get(id)._parts ?? []).toEqual([])
    expect(stateOf(id, 'booleanState').stateValue).toBe(false)
    expect(stateOf(id, 'powerSource').batPercentRemaining).toBe(160)
  })
})

describe('shutoff valve', () => {
  const id = 'valve-1-ShutoffValve'
  const close = () => endpointOf(id).act((agent: any) => agent.valveConfigurationAndControl.close())

  it('shows the valve and closes it', async () => {
    const { platform, sent } = await start({
      devices: [valve],
    })
    await started(platform, id)
    expect(stateOf(id, 'valveConfigurationAndControl').currentState).toBe(1)

    await close()

    expect(sent()).toEqual([
      [
        '/waterLeakDetectors/valve-1',
        { state: 'closed' },
      ],
    ])
    expect(stateOf(id, 'valveConfigurationAndControl').currentState).toBe(0)
  })

  it('does not say closed when the state is not known, and asks for it at once', async () => {
    const { platform, get } = await start({
      devices: [
        { ...valve, actuatorValve: undefined },
      ],
    })
    await started(platform, id)
    const current = () => stateOf(id, 'valveConfigurationAndControl').currentState

    expect(current()).toBeNull()
    await until(() => expect(get).toHaveBeenCalledWith(expect.stringContaining('/waterLeakDetectors/valve-1'), expect.anything()))

    get.mockResolvedValue({
      data: valve,
    })
    // The first request can still be on its way, and then this one does nothing
    await until(async () => {
      await platform.matterDevices.get(id).refresh()
      expect(current()).toBe(1)
    })
  })

  it('stays open when Resideo refuses to close it', async () => {
    const { platform, post, log } = await start({
      devices: [valve],
    })
    await started(platform, id)
    post.mockRejectedValue(new Error('Request failed with status code 500'))

    await expect(close()).rejects.toThrow()

    expect(stateOf(id, 'valveConfigurationAndControl').currentState).toBe(1)
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('status code 500'))
  })
})

describe('after a change', () => {
  const id = 'valve-1-ShutoffValve'
  const close = () => endpointOf(id).act((agent: any) => agent.valveConfigurationAndControl.close())

  // Resideo needs a while to show a change, and the valve jumped back to open
  it('does not go back to the old state while Resideo still reports it', async () => {
    const { platform, get } = await start({
      devices: [valve],
    })
    await started(platform, id)
    await close()
    get.mockClear()

    await platform.matterDevices.get(id).refresh()

    expect(get).not.toHaveBeenCalled()
    expect(stateOf(id, 'valveConfigurationAndControl').currentState).toBe(0)
  })

  it('tries again when the settings say so', async () => {
    const { platform, post, sent } = await start({
      devices: [valve],
      options: {
        devices: [
          {
            deviceID: 'valve-1',
            retry: true,
            maxRetries: 2,
            delayBetweenRetries: 0.01,
          },
        ],
      },
    })
    await started(platform, id)
    post.mockRejectedValueOnce(new Error('Request failed with status code 500'))

    await close()

    expect(sent()).toHaveLength(2)
    expect(stateOf(id, 'valveConfigurationAndControl').currentState).toBe(0)
  })
})

describe('thermostat', () => {
  const id = 'LCC-1-Thermostat'
  const state = () => stateOf(id, 'thermostat', 'thermostat')

  it('shows the temperatures, mode, humidity and fan', async () => {
    const { platform } = await start({
      devices: [thermostat],
    })
    await started(platform, id)

    expect(state()).toMatchObject({
      localTemperature: 2111,
      occupiedHeatingSetpoint: 2000,
      occupiedCoolingSetpoint: 2444,
      systemMode: 4,
      thermostatRunningState: expect.objectContaining({ heat: true, cool: false }),
    })
    expect(stateOf(id, 'relativeHumidityMeasurement', 'humidity').measuredValue).toBe(4500)
    expect(stateOf(id, 'fanControl', 'fan').fanMode).toBe(5)
  })

  it('shows a new room temperature', async () => {
    const device = structuredClone(thermostat)
    const { platform } = await start({
      devices: [device],
    })
    await started(platform, id)

    device.indoorTemperature = 72
    await platform.matterDevices.get(id).refresh()

    await until(() => expect(state().localTemperature).toBe(2222))
  })

  it('has no humidity, and not 0%, when Resideo does not give it any more', async () => {
    const device: Record<string, any> = structuredClone(thermostat)
    const { platform } = await start({
      devices: [device],
    })
    await started(platform, id)

    device.indoorHumidity = null
    await platform.matterDevices.get(id).refresh()

    await until(() => expect(stateOf(id, 'relativeHumidityMeasurement', 'humidity').measuredValue).toBeNull())
  })

  it('sends the mode and both temperatures in one request', async () => {
    const { platform, sent } = await start({
      devices: [thermostat],
      // Long enough for all three to arrive on a busy computer
      options: { pushRate: 0.2 },
    })
    await started(platform, id)

    await write(id, 'thermostat', {
      thermostat: { systemMode: 1 },
    })
    await write(id, 'thermostat', {
      thermostat: { occupiedHeatingSetpoint: 2111 },
    })
    await write(id, 'thermostat', {
      thermostat: { occupiedCoolingSetpoint: 2500 },
    })

    await until(() => expect(sent()).toEqual([
      [
        '/thermostats/LCC-1',
        {
          mode: 'Auto',
          thermostatSetpointStatus: 'PermanentHold',
          autoChangeoverActive: true,
          heatSetpoint: 70,
          coolSetpoint: 77,
        },
      ],
    ]))
    await until(() => expect(state()).toMatchObject({ systemMode: 1, occupiedHeatingSetpoint: 2111, occupiedCoolingSetpoint: 2500 }))
  })

  it('stays off when somebody turned it off on the wall before a change of the temperature', async () => {
    const device = structuredClone(thermostat)
    const { platform, sent } = await start({
      devices: [device],
    })
    await started(platform, id)
    // From here on the plugin has its own copy of the device
    await platform.matterDevices.get(id).refresh()
    device.changeableValues = { ...device.changeableValues, mode: 'Off' }

    await write(id, 'thermostat', {
      thermostat: { occupiedHeatingSetpoint: 2111 },
    })

    await until(() => expect(sent()[0]?.[1]).toMatchObject({ mode: 'Off', heatSetpoint: 70 }))
    await until(() => expect(state().systemMode).toBe(0))
  })

  it('sends no temperature when Resideo does not give the mode', async () => {
    const { platform, get, sent } = await start({
      devices: [thermostat],
    })
    await started(platform, id)
    get.mockRejectedValue(new Error('connect ECONNREFUSED'))

    await write(id, 'thermostat', {
      thermostat: { occupiedHeatingSetpoint: 2200 },
    })

    await until(() => expect(state().occupiedHeatingSetpoint).toBe(2000))
    expect(sent()).toEqual([])
  })

  it('puts the old temperature back when Resideo refuses the new one', async () => {
    const { platform, post } = await start({
      devices: [thermostat],
    })
    await started(platform, id)
    post.mockRejectedValue(new Error('Request failed with status code 400'))

    await write(id, 'thermostat', {
      thermostat: { occupiedHeatingSetpoint: 2200 },
    })

    await until(() => expect(post).toHaveBeenCalledWith(expect.stringContaining('/LCC-1'), expect.anything(), expect.anything()))
    await until(() => expect(state().occupiedHeatingSetpoint).toBe(2000))
  })

  // The request for this model has no mode in it, so it would go on heating
  it('does not show off for a model of which the mode cannot be changed', async () => {
    const { platform, sent, log } = await start({
      devices: [
        { ...thermostat, deviceModel: 'Unknown' },
      ],
    })
    await started(platform, id)

    await write(id, 'thermostat', {
      thermostat: { systemMode: 0 },
    })

    await until(() => expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('cannot be changed')))
    await until(() => expect(state().systemMode).toBe(4))
    expect(sent()).toEqual([])
  })

  it('does not send Resideo\'s own changes back to it', async () => {
    const device = structuredClone(thermostat)
    const { platform, sent } = await start({
      devices: [device],
    })
    await started(platform, id)

    device.changeableValues = {
      ...device.changeableValues,
      mode: 'Cool',
      heatSetpoint: 64,
      coolSetpoint: 72,
    }
    await platform.matterDevices.get(id).refresh()
    await until(() => expect(state()).toMatchObject({ systemMode: 3, occupiedHeatingSetpoint: 1778, occupiedCoolingSetpoint: 2222 }))
    await new Promise(resolve => setTimeout(resolve, 100))

    expect(sent()).toEqual([])
  })

  // Out of auto mode Resideo lets the two temperatures touch, and Matter does not
  it('shows temperatures which are closer together than Matter allows', async () => {
    const device = structuredClone(thermostat)
    device.changeableValues = {
      ...device.changeableValues,
      mode: 'Cool',
      heatSetpoint: 72,
      coolSetpoint: 72,
    }
    const { platform, sent } = await start({
      devices: [device],
    })
    await started(platform, id)

    expect(state()).toMatchObject({ occupiedCoolingSetpoint: 2222, occupiedHeatingSetpoint: 2062 })
    await write(id, 'thermostat', {
      thermostat: { occupiedCoolingSetpoint: 2300 },
    })

    // The heating temperature on the thermostat stays what it was
    await until(() => expect(sent()[0]?.[1]).toMatchObject({ coolSetpoint: 73, heatSetpoint: 72 }))
  })

  it('shows heat, and not off, while it heats in a mode Matter does not have', async () => {
    const { platform } = await start({
      devices: [
        {
          ...thermostat,
          changeableValues: { ...thermostat.changeableValues, mode: 'Other' },
        },
      ],
    })
    await started(platform, id)

    expect(state().systemMode).toBe(4)
  })

  it('has no auto mode when the thermostat has none', async () => {
    const { platform } = await start({
      devices: [
        {
          ...thermostat,
          allowedModes: ['Heat', 'Off', 'Cool'],
        },
      ],
    })
    await started(platform, id)

    expect(state().featureMap).toMatchObject({ heating: true, cooling: true, autoMode: false })
    await write(id, 'thermostat', {
      thermostat: { occupiedHeatingSetpoint: 2100 },
    })
    await until(() => expect(state().occupiedHeatingSetpoint).toBe(2111))
  })

  it.each([
    [
      'Heat',
      { heating: true, cooling: false },
    ],
    [
      'Cool',
      { heating: false, cooling: true },
    ],
  ])('has only the parts of a thermostat that can just %s', async (mode, features) => {
    const { platform } = await start({
      devices: [
        {
          ...thermostat,
          allowedModes: [mode, 'Off'],
          changeableValues: { ...thermostat.changeableValues, mode },
        },
      ],
    })
    await started(platform, id)

    expect(state().featureMap).toMatchObject({ ...features, autoMode: false })
  })

  it('turns the fan on and back to auto', async () => {
    const { platform, sent } = await start({
      devices: [thermostat],
    })
    await started(platform, id)

    await write(id, 'fan', {
      fanControl: { fanMode: 3 },
    })
    await until(() => expect(sent()).toEqual([
      [
        '/thermostats/LCC-1/fan',
        { mode: 'On' },
      ],
    ]))
    await until(() => expect(stateOf(id, 'fanControl', 'fan').percentCurrent).toBe(100))

    await write(id, 'fan', {
      fanControl: { fanMode: 5 },
    })
    await until(() => expect(sent()[1]).toEqual([
      '/thermostats/LCC-1/fan',
      { mode: 'Auto' },
    ]))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(sent()).toHaveLength(2)
  })

  it('uses the fan mode mapping from the settings', async () => {
    const { platform, sent } = await start({
      devices: [thermostat],
      options: {
        devices: [
          {
            deviceID: 'LCC-1',
            thermostat: {
              fan_mode_mapping: { off_mode: 'Auto', on_mode: 'Circulate' },
            },
          },
        ],
      },
    })
    await started(platform, id)

    await write(id, 'fan', {
      fanControl: { percentSetting: 60 },
    })
    await until(() => expect(sent()[0]).toEqual([
      '/thermostats/LCC-1/fan',
      { mode: 'Circulate' },
    ]))
  })
})

describe('room sensors', () => {
  it('shows the temperature, occupancy, humidity and battery of a room', async () => {
    const { platform } = await start({
      devices: [t9],
    })
    const id = 'IndoorAirSensor-S1-RoomSensor'
    await started(platform, id)

    expect(live.get(id).displayName).toBe('Bedroom')
    expect(stateOf(id, 'temperatureMeasurement', 'temperature').measuredValue).toBe(1889)
    expect(stateOf(id, 'occupancySensing', 'occupancy').occupancy).toMatchObject({ occupied: true })
    expect(stateOf(id, 'relativeHumidityMeasurement', 'humidity').measuredValue).toBe(5100)
    expect(stateOf(id, 'powerSource').batChargeLevel).toBe(0)
    expect(platform.matterDevices.has('IndoorAirSensor-S1-RoomSensorThermostat')).toBe(false)
  })

  it('gives a room its own thermostat, which makes the thermostat follow that room', async () => {
    const { platform, put, sent } = await start({
      devices: [t9],
      options: {
        devices: [
          {
            deviceID: 'LCC-9',
            thermostat: {
              roompriority: { deviceType: 'Thermostat', priorityType: 'PickARoom' },
            },
          },
        ],
      },
    })
    const id = 'IndoorAirSensor-S1-RoomSensorThermostat'
    await started(platform, id)
    expect(live.get(id).displayName).toBe('Bedroom Thermostat')
    expect(stateOf(id, 'thermostat', 'thermostat').localTemperature).toBe(1889)

    await write(id, 'thermostat', {
      thermostat: { systemMode: 3 },
    })

    await until(() => expect(sent()[0]?.[1]).toMatchObject({ mode: 'Cool' }))
    expect(put.mock.calls[0][1]).toEqual({
      currentPriority: {
        priorityType: 'PickARoom',
        selectedRooms: [5],
      },
    })
  })

  it.each([
    { homeKit: 'IndoorAirSensor-1-RoomSensorThermostat', owner: 'S1', removed: 1 },
    { homeKit: 'IndoorAirSensor-S1-RoomSensorThermostat', owner: 'S1', removed: 1 },
    { homeKit: 'IndoorAirSensor-1-RoomSensorThermostat', owner: 'S2', removed: 0 },
  ])('takes $removed room thermostat of sensor $owner with ID $homeKit out of HomeKit', async ({ homeKit, owner, removed }) => {
    const { platform, api } = await start({
      devices: [t9],
      options: {
        devices: [
          {
            deviceID: 'LCC-9',
            thermostat: {
              roompriority: { deviceType: 'Thermostat' },
            },
          },
        ],
      },
      homeKit: [homeKit],
      owners: { [homeKit]: owner },
    })
    await started(platform, 'IndoorAirSensor-S1-RoomSensorThermostat')

    expect(api.unregisterPlatformAccessories).toHaveBeenCalledTimes(removed)
  })

  it('hides a room which is hidden by its serial number, as the Devices tab saves it', async () => {
    const { platform, api } = await start({
      devices: [t9],
      options: {
        devices: [
          { deviceID: 'S1', hide_device: true },
        ],
      },
      homeKit: ['IndoorAirSensor-S1-RoomSensor'],
    })
    await started(platform, 'LCC-9-Thermostat')

    await until(() => expect(api.unregisterPlatformAccessories).toHaveBeenCalledOnce())
    expect(platform.matterDevices.has('IndoorAirSensor-S1-RoomSensor')).toBe(false)
  })
})

describe('moving between HomeKit and Matter', () => {
  const id = 'leak-1-LeakDetector'

  it('takes the device out of HomeKit once Matter has it', async () => {
    const { platform, api } = await start({
      devices: [leak],
      homeKit: [id],
    })
    await started(platform, id)

    expect(api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(platform.accessories).toEqual([])
  })

  // Matter mode used to remove every HomeKit accessory and add no Matter one
  it('keeps the device in HomeKit when Matter refuses it', async () => {
    const { platform, api, homeKitDevices, log } = await start({
      devices: [leak, valve],
      homeKit: [id],
      refuse: ({ UUID }) => UUID === id,
    })
    await started(platform, 'valve-1-ShutoffValve')

    expect(homeKitDevices).toEqual(['leak-1'])
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(platform.accessories).toHaveLength(1)
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('uses HomeKit instead'))
  })

  it('removes a hidden device from both', async () => {
    const { platform, api } = await start({
      devices: [leak],
      homeKit: [id],
      matterCache: [id],
      options: {
        devices: [
          { deviceID: 'leak-1', hide_device: true },
        ],
      },
    })

    await until(() => expect(api.matter.unregisterPlatformAccessories).toHaveBeenCalledTimes(1))
    await until(() => expect(api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1))
    expect(platform.matterDevices.size).toBe(0)
  })

  it.each([
    [
      'preferMatter is off',
      {
        options: { preferMatter: false },
      },
    ],
    [
      'enableMatter is off',
      {
        options: { enableMatter: false },
      },
    ],
    [
      'Homebridge is too old',
      { version: false },
    ],
    [
      'Matter is off for the bridge',
      { matterOn: false },
    ],
  ])('uses HomeKit when %s', async (_reason, options) => {
    const { platform } = await start({ devices: [], ...options })

    expect(platform).toBeInstanceOf(ResideoPlatform)
    expect(platform).not.toBeInstanceOf(ResideoMatterPlatform)
  })

  it('removes the Matter accessories after Matter is turned off in the settings', async () => {
    const { api } = await start({
      devices: [
        { ...leak, deviceClass: 'Other' },
      ],
      matterCache: [id],
      options: { preferMatter: false },
    })

    await until(() => expect(api.matter.unregisterPlatformAccessories).toHaveBeenCalledWith(
      '@homebridge-plugins/homebridge-resideo',
      'Resideo',
      [
        expect.objectContaining({ UUID: id }),
      ],
    ))
  })
})
