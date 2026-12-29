/* Copyright(C) 2022-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * Platform.HAP.ts: homebridge-resideo.
 */
import type { API, DynamicPlatformPlugin, HAP, Logging, MatterAccessory, PlatformAccessory } from 'homebridge'

import type { HttpClient } from './http-client.js'
import type {
  accessoryAttribute,
  devicesConfig,
  location,
  locations,
  options,
  resideoDevice,
  ResideoPlatformConfig,
  sensorAccessory,

  T9groups,
} from './settings.js'

import { readFileSync } from 'node:fs'
import { stringify } from 'node:querystring'

import { LeakSensor } from './devices/leaksensors.js'
import { RoomSensors } from './devices/roomsensors.js'
import { RoomSensorThermostat } from './devices/roomsensorthermostats.js'
import { Thermostats } from './devices/thermostats.js'
import { Valve } from './devices/valve.js'
import { NativeHttpClient } from './http-client.js'
import { showNoResponse } from './no-response.js'
import { replaceFile } from './replace-file.js'
import {
  DeviceURL,
  LocationURL,
  PLATFORM_NAME,
  PLUGIN_NAME,
  TokenURL,
} from './settings.js'

/** The first wait before looking for the devices again. It doubles each time, up to the longest. */
const DISCOVERY_RETRY_MS = 30 * 1000
const DISCOVERY_RETRY_MAX_MS = 5 * 60 * 1000
/** The wait after Resideo said no, as asking again soon does not help then */
const DISCOVERY_RETRY_REFUSED_MS = 10 * 60 * 1000

export class ResideoPlatform implements DynamicPlatformPlugin {
  public accessories: PlatformAccessory[] = []
  /** Matter accessories from the last run, by UUID */
  public readonly matterAccessories = new Map<string, MatterAccessory>()
  public readonly api: API
  public readonly log: Logging
  protected readonly hap: HAP
  public config!: ResideoPlatformConfig
  public sensorData = []
  refreshInterval: any
  private tokenRequest?: Promise<void>
  private discoveryTimer?: ReturnType<typeof setTimeout>
  /** The devices and rooms which are done, for when the plugin has to look again */
  private readonly alreadySetUp = new Set<string>()
  /** Whether Resideo said no, instead of not being reached */
  private refused = false
  private stopped = false
  locations?: locations
  sensorAccessory!: sensorAccessory
  firmware!: accessoryAttribute['softwareRevision']
  platformConfig!: ResideoPlatformConfig
  platformLogging!: options['logging']
  platformRefreshRate!: options['refreshRate']
  platformPushRate!: options['pushRate']
  platformMaxRetries: options['maxRetries']
  platformDelayBetweenRetries: options['delayBetweenRetries']
  version!: string
  action!: string

  public httpClient: HttpClient = new NativeHttpClient(() => ({
    responseType: 'json',
    headers: {
      'Authorization': `Bearer ${this.config.credentials?.accessToken ?? ''}`,
      'Content-Type': 'application/json',
    },
    params: {
      apikey: this.config.credentials?.consumerKey ?? '',
    },
  }))

  constructor(log: Logging, config: ResideoPlatformConfig, api: API) {
    this.api = api
    this.hap = this.api.hap
    this.log = log
    if (!config) {
      return
    }

    this.config = {
      platform: 'Resideo',
      name: config.name,
      credentials: config.credentials,
      options: config.options,
    }

    // Plugin Configuration
    this.getPlatformLogSettings()
    this.getPlatformRateSettings()
    this.getPlatformConfigSettings()
    this.getVersion()

    // Finish initializing the platform
    this.debugLog(`Finished initializing platform: ${config.name}`)

    try {
      this.verifyConfig()
      this.debugLog('Config OK')
    } catch (e: any) {
      this.action = 'get Valid Config'
      this.apiError(e)
      return
    }

    // Stop the token refresh and every device's polling on the way out. Without
    // this the intervals kept calling the Resideo API while the bridge was tearing
    // down, and held the process open until they were killed.
    this.api.on('shutdown', () => {
      this.stopped = true
      clearTimeout(this.discoveryTimer)
      if (this.refreshInterval) {
        clearInterval(this.refreshInterval)
        this.refreshInterval = undefined
      }
      this.accessories.forEach(accessory => accessory.control?.shutdown?.())
    })

    this.api.on('didFinishLaunching', async () => {
      this.debugLog('Executed didFinishLaunching callback')
      await this.holdRestoredMatterAccessories()
      await this.findDevices()
    })
  }

  /**
   * Look for the devices, and look again later when that fails. After a power cut
   * the internet can come back minutes after Homebridge.
   */
  private async findDevices(attempt = 0): Promise<void> {
    this.refused = false
    await this.refreshAccessToken()
    if (this.stopped) {
      return
    }
    // Presence only. Printing the token means anyone who turns on debug to
    // troubleshoot - exactly when this fires - and then pastes their log into
    // a GitHub issue publishes a working credential (see #927).
    this.debugLog(`accessToken: ${this.config.credentials?.accessToken ? 'set' : 'not set'}`)
    if (this.config.credentials?.accessToken && await this.discoverDevices()) {
      return
    }
    if (this.stopped) {
      return
    }
    if (this.refused) {
      this.errorLog('Resideo refused the request. If this keeps happening, link your Resideo account again in the plugin settings.')
    }
    const delay = this.refused
      ? DISCOVERY_RETRY_REFUSED_MS
      : Math.min(DISCOVERY_RETRY_MS * 2 ** attempt, DISCOVERY_RETRY_MAX_MS)
    this.warnLog(`Could not get all your devices from Resideo, trying again in ${delay / 1000} seconds.`)
    // Looking again starts with a new access token, so the timer for it can wait
    clearInterval(this.refreshInterval)
    this.discoveryTimer = setTimeout(() => this.findDevices(attempt + 1), delay)
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.debugLog(`Loading accessory from cache: ${accessory.displayName}`)
    showNoResponse(this.hap, accessory)
    this.accessories.push(accessory)
  }

  configureMatterAccessory(accessory: MatterAccessory) {
    this.debugLog(`Loading Matter accessory from cache: ${accessory.displayName}`)
    this.matterAccessories.set(accessory.UUID, accessory)
  }

  /** Only for the platform that uses them */
  protected async holdRestoredMatterAccessories(): Promise<void> {}

  /**
   * Devices use HomeKit here, so a Matter accessory is left over from before a
   * Matter setting was turned off. It would show every device twice, and no
   * longer react.
   */
  protected async removeLeftoverMatterAccessories(): Promise<void> {
    if (this.matterAccessories.size === 0 || !this.api.matter) {
      return
    }
    this.infoLog(`Removing ${this.matterAccessories.size} Matter accessories, as the devices use HomeKit`)
    await this.api.matter.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
      ...this.matterAccessories.values(),
    ])
    this.matterAccessories.clear()
  }

  verifyConfig() {
    this.config.options = this.config.options || {}
    this.config.credentials = this.config.credentials || {}

    if (this.config.options.devices) {
      for (const deviceConfig of this.config.options.devices) {
        // A missing device class is fine: Resideo gives the class of every
        // device, and that one is used even when the config has its own
        if (!deviceConfig.deviceID) {
          throw new Error('The devices config section is missing the "Device ID" in the config, Check Your Config.')
        }
      }
    }

    if (this.config.options.refreshRate! < 30) {
      throw new Error('Refresh Rate must be above 30 seconds.')
    }

    if (!this.config.options.refreshRate) {
      this.config.options.refreshRate = 120
      this.debugWarnLog('Using Default Refresh Rate of 2 Minutes.')
    }

    if (!this.config.options.pushRate) {
      this.config.options.pushRate = 0.1
      this.debugWarnLog('Using Default Push Rate.')
    }

    if (!this.config.credentials) {
      throw new Error('Missing Credentials')
    }
    if (!this.config.credentials.consumerKey) {
      throw new Error('Missing consumerKey')
    }
    if (!this.config.credentials.refreshToken) {
      throw new Error('Missing refreshToken')
    }
  }

  async refreshAccessToken() {
    clearInterval(this.refreshInterval)
    await this.getAccessToken()
    // Another refresh can have started one in the meantime
    clearInterval(this.refreshInterval)
    if (!this.stopped) {
      this.refreshInterval = setInterval(async () => this.getAccessToken(), (1800 / 3) * 1000)
    }
  }

  /** Get a new access token. Asking while a request is on its way waits for that one. */
  async getAccessToken(): Promise<void> {
    this.tokenRequest ??= this.requestAccessToken().finally(() => {
      this.tokenRequest = undefined
    })
    await this.tokenRequest
  }

  private async requestAccessToken(): Promise<void> {
    const credentials = this.config.credentials!
    if (!credentials.consumerSecret || !credentials.consumerKey || !credentials.refreshToken) {
      this.warnLog('Please re-link your account in the Homebridge UI.')
      this.refused = true
      return
    }
    try {
      const result: any = (await this.httpClient.post(
        TokenURL,
        stringify({
          grant_type: 'refresh_token',
          refresh_token: credentials.refreshToken,
        }),
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          auth: {
            username: credentials.consumerKey,
            password: credentials.consumerSecret,
          },
          params: {},
          responseType: 'json',
        },
      )).data
      if (!result?.access_token) {
        throw new Error('Resideo gave no access token')
      }

      credentials.accessToken = result.access_token
      this.debugLog('Got access token')
      // Keep the one we have when Resideo gives none, or no later request can work
      if (result.refresh_token && result.refresh_token !== credentials.refreshToken) {
        // Never the token itself: people share their debug log when they ask for help
        this.debugLog('Resideo gave a new refresh token')
        await this.updateRefreshToken(result.refresh_token)
        credentials.refreshToken = result.refresh_token
      }
    } catch (e: any) {
      this.refused ||= isRefusal(e)
      this.action = 'refresh access token'
      this.apiError(e)
    }
  }

  async updateRefreshToken(newRefreshToken: string) {
    try {
      if (!newRefreshToken) {
        throw new Error('New token not provided')
      }

      const currentConfig = JSON.parse(readFileSync(this.api.user.configPath(), 'utf8'))
      if (!Array.isArray(currentConfig.platforms)) {
        throw new TypeError('Cannot find platforms array in config')
      }

      const pluginConfig = currentConfig.platforms.find((x: { platform: string }) => x.platform === PLATFORM_NAME)
      if (!pluginConfig) {
        throw new Error(`Cannot find config for ${PLATFORM_NAME} in platforms array`)
      }

      if (typeof pluginConfig.credentials !== 'object') {
        throw new TypeError('pluginConfig.credentials is not an object')
      }

      pluginConfig.credentials.refreshToken = newRefreshToken
      replaceFile(this.api.user.configPath(), JSON.stringify(currentConfig, null, 4))
      this.debugLog('Homebridge config.json has been updated with new refresh token.')
    } catch (e: any) {
      this.action = 'refresh token in config'
      this.apiError(e)
    }
  }

  async discoverlocations(): Promise<location[]> {
    const locations = (await this.httpClient.get<location[]>(LocationURL)).data
    return locations
  }

  public async getCurrentSensorData(location: location, device: resideoDevice & devicesConfig, group: T9groups) {
    if (!this.sensorData[device.deviceID] || this.sensorData[device.deviceID].timestamp < Date.now()) {
      const response: any = await this.httpClient.get(`${DeviceURL}/thermostats/${device.deviceID}/group/${group.id}/rooms`, {
        params: {
          locationId: location.locationID,
        },
      })
      this.sensorData[device.deviceID] = {
        timestamp: Date.now() + 45000,
        data: this.normalizeSensorDate(response.data),
      }
      this.debugLog(`getCurrentSensorData ${device.deviceType} ${device.deviceModel}: ${this.sensorData[device.deviceID]}`)
    } else {
      this.debugLog(`getCurrentSensorData Cache ${device.deviceType} ${device.deviceModel} - ${device.userDefinedDeviceName}`)
    }
    return this.sensorData[device.deviceID].data
  }

  private normalizeSensorDate(sensorRoomData: { rooms: any }) {
    const normalized = [] as any
    for (const room of sensorRoomData.rooms) {
      normalized[room.id] = [] as any
      for (const sensorAccessory of room.accessories) {
        sensorAccessory.roomId = room.id
        normalized[room.id][sensorAccessory.accessoryId] = sensorAccessory
      }
    }
    return normalized
  }

  public async getSoftwareRevision(location: location, device: resideoDevice & devicesConfig) {
    if (device.deviceModel.startsWith('T9') && device.groups) {
      for (const group of device.groups) {
        const roomsensors = await this.getCurrentSensorData(location, device, group)
        if (device.thermostat?.roompriority?.deviceType) {
          this.infoLog(`Total Rooms Found: ${roomsensors.length}`)
        }
        for (const accessories of roomsensors) {
          for (const key in accessories) {
            const sensorAccessory = accessories[key]
            if (sensorAccessory.accessoryAttribute?.type?.startsWith('Thermostat')) {
              this.debugLog(`groupId: ${group.id}, roomId: ${sensorAccessory.roomId}, accessoryId: ${sensorAccessory.accessoryId}, name: ${sensorAccessory.accessoryAttribute.name}, softwareRevision: ${sensorAccessory.accessoryAttribute.softwareRevision}`)
              return sensorAccessory.accessoryAttribute.softwareRevision
            }
          }
        }
      }
    }
  }

  /**
   * Set up every device which is not done yet. Gives whether that is all of them,
   * so whether there is no need to look again.
   */
  protected async discoverDevices(): Promise<boolean> {
    let complete = true
    try {
      const locations = await this.discoverlocations() as locations ?? []
      // Homebridge can shut down while Resideo answers
      if (this.stopped) {
        return true
      }
      this.infoLog(`Total Locations Found: ${locations?.length}`)
      if (locations.length === 0) {
        this.debugWarnLog('No locations found.')
        return false
      }
      for (const location of locations) {
        this.infoLog(`Total Devices Found at ${location.name}: ${location.devices.length}`)
        const deviceLists = location.devices
        const devices = this.config.options?.devices
          ? this.mergeByDeviceID(deviceLists.map((device) => {
              const deviceID = String(device.deviceID).trim()
              this.debugLog(`Device List deviceID: ${deviceID}`)
              return { ...device, deviceID }
            }), this.config.options.devices.map((device) => {
              const deviceID = String(device.deviceID).trim()
              this.debugLog(`Config deviceID: ${deviceID}`)
              return { ...device, deviceID }
            }))
          : deviceLists.map((v: any) => v)
        for (const device of devices) {
          this.debugLog(`Discovered Device with Config: ${JSON.stringify(device)}`)
          if (!await this.deviceClass(location, device)) {
            complete = false
          }
        }
      }
      await this.removeLeftoverMatterAccessories()
    } catch (e: any) {
      this.refused ||= isRefusal(e)
      this.action = 'Discover Locations'
      this.apiError(e)
      return false
    }
    return complete
  }

  /**
   * Set up a device or a room, only once. One which fails is not tried again, as
   * that is not about the connection, and does not keep the others from starting.
   */
  private async setUpOnce(key: string, setUp: () => Promise<void>): Promise<void> {
    if (this.stopped || this.alreadySetUp.has(key)) {
      return
    }
    this.alreadySetUp.add(key)
    try {
      await setUp()
    } catch (e: any) {
      this.action = `set up ${key}`
      this.apiError(e)
    }
  }

  protected mergeByDeviceID(a1: { deviceID: string }[], a2: any[]) {
    return a1.map((itm: { deviceID: string }) => {
      const match = a2.find((item: { deviceID: string }) => item.deviceID === itm.deviceID)
      if (match) {
        this.debugLog(`Merging deviceID: ${itm.deviceID}`)
      } else {
        this.debugLog(`No match found for deviceID: ${itm.deviceID}`)
      }
      return {
        ...match,
        ...itm,
      }
    })
  }

  /** Gives whether there is no need to look for this device again */
  private async deviceClass(location: location, device: resideoDevice & devicesConfig): Promise<boolean> {
    const key = `${device.deviceClass} ${device.deviceID} @ ${location.locationID}`
    switch (device.deviceClass) {
      case 'ShutoffValve':
        this.debugLog(`Discovered ${device.userDefinedDeviceName} ${device.deviceClass} @ ${location.name}`)
        await this.setUpOnce(key, () => this.createValve(location, device))
        return true
      case 'LeakDetector':
        this.debugLog(`Discovered ${device.userDefinedDeviceName} ${device.deviceClass} @ ${location.name}`)
        await this.setUpOnce(key, () => this.createLeak(location, device))
        return true
      case 'Thermostat':
        this.debugLog(`Discovered ${device.userDefinedDeviceName} ${device.deviceClass} (${device.deviceModel}) @ ${location.name}`)
        await this.setUpOnce(key, () => this.createThermostat(location, device))
        if (device.deviceModel?.startsWith('T9')) {
          this.debugLog(`Discovering Room Sensor(s) for ${device.userDefinedDeviceName} ${device.deviceClass} (${device.deviceModel})`)
          return await this.discoverRoomSensors(location, device)
        }
        return true
      default:
        this.infoLog(`Device: ${device.userDefinedDeviceName} with Device Class: ${device.deviceClass} is currently not supported. Submit Feature Requests Here: https://git.io/JURLY`)
        return true
    }
  }

  /** Gives whether there is no need to look for these rooms again */
  private async discoverRoomSensors(location: location, device: resideoDevice & devicesConfig): Promise<boolean> {
    await this.setUpOnce(`rooms of ${device.deviceID} @ ${location.locationID}`, async () => this.roomsensordisplaymethod(device))
    if (!device.groups) {
      return true
    }
    const groups: { group: T9groups, rooms: any }[] = []
    try {
      for (const group of device.groups) {
        groups.push({ group, rooms: await this.getCurrentSensorData(location, device, group) })
      }
    } catch (e: any) {
      this.action = 'Find Room Sensor(s)'
      this.apiError(e)
      // Some answers stay the same, such as rooms which do not exist
      if (isRefusal(e) && e.status !== 401 && e.status !== 429) {
        return true
      }
      this.refused ||= isRefusal(e)
      return false
    }
    this.debugLog(`Discovered ${device.groups.length} Group(s) for ${device.userDefinedDeviceName} ${device.deviceClass} (${device.deviceModel})`)
    for (const { group, rooms } of groups) {
      for (const accessories of rooms) {
        for (const id in accessories) {
          const sensorAccessory = accessories[id]
          if (sensorAccessory.accessoryAttribute?.type?.startsWith('IndoorAirSensor')) {
            this.debugLog(`Discovered Room Sensor groupId: ${sensorAccessory.roomId}, roomId: ${sensorAccessory.accessoryId}, accessoryId: ${sensorAccessory.accessoryAttribute.name}`)
            if (sensorAccessory.accessoryAttribute.model === '0') {
              sensorAccessory.accessoryAttribute.model = '4352'
            }
            const roomDevice = this.withRoomSettings(device, sensorAccessory)
            const key = `${sensorAccessory.accessoryAttribute.serialNumber} of ${device.deviceID} group ${group.id}`
            await this.setUpOnce(`room sensor ${key}`, () => this.createRoomSensors(location, roomDevice, group, sensorAccessory))
            await this.setUpOnce(`room thermostat ${key}`, () => this.createRoomSensorThermostat(location, roomDevice, group, sensorAccessory))
          }
        }
      }
    }
    return true
  }

  /**
   * The thermostat with the settings of one of its rooms. The Devices tab saves
   * a room sensor by its serial number, as it has no device ID of its own.
   */
  private withRoomSettings(device: resideoDevice & devicesConfig, sensorAccessory: sensorAccessory): resideoDevice & devicesConfig {
    const serialNumber = String(sensorAccessory.accessoryAttribute.serialNumber).trim()
    const room = this.config.options?.devices?.find(entry => String(entry.deviceID).trim() === serialNumber)
    if (!room) {
      return device
    }
    const { hide_device, external, logging, refreshRate, pushRate, retry, maxRetries, delayBetweenRetries } = room
    const own = Object.entries({
      external,
      logging,
      refreshRate,
      pushRate,
      retry,
      maxRetries,
      delayBetweenRetries,
    })
      .filter(([, value]) => value !== undefined)
    return {
      ...device,
      ...Object.fromEntries(own),
      ...(hide_device && {
        thermostat: {
          ...device.thermostat,
          roomsensor: { ...device.thermostat?.roomsensor, hide_roomsensor: true },
          roompriority: { ...device.thermostat?.roompriority, deviceType: undefined },
        },
      }),
    }
  }

  private roomsensordisplaymethod(device: resideoDevice & devicesConfig) {
    if (device.thermostat?.roompriority) {
      if (device.thermostat?.roompriority.deviceType && !device.hide_device) {
        this.warnLog('Displaying Thermostat(s) for Each Room Sensor(s).')
      }
      if (!device.thermostat?.roompriority.deviceType && !device.hide_device) {
        this.warnLog('Only Displaying Room Sensor(s).')
      }
    }
  }

  protected async createThermostat(location: location, device: resideoDevice & devicesConfig) {
    const uuid = this.api.hap.uuid.generate(`${device.deviceID}-${device.deviceClass}`)
    const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid)

    if (existingAccessory) {
      if (await this.registerDevice(device)) {
        this.infoLog(`Restoring existing accessory from cache: ${existingAccessory.displayName} DeviceID: ${device.deviceID}`)
        existingAccessory.displayName = device.configDeviceName
          ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
          : await this.validateAndCleanDisplayName(device.userDefinedDeviceName, 'userDefinedDeviceName', device.userDefinedDeviceName)
        await this.thermostatFirmwareExistingAccessory(device, existingAccessory, location)
        existingAccessory.context.device = device
        existingAccessory.context.deviceID = device.deviceID
        existingAccessory.context.model = device.deviceModel
        this.api.updatePlatformAccessories([existingAccessory])
        existingAccessory.control = new Thermostats(this, existingAccessory, location, device)
        this.debugLog(`${device.deviceClass} uuid: ${device.deviceID}-${device.deviceClass} (${existingAccessory.UUID})`)
      } else {
        this.unregisterPlatformAccessories(existingAccessory)
      }
    } else if (await this.registerDevice(device)) {
      if (!device.external) {
        this.infoLog(`Adding new accessory: ${device.userDefinedDeviceName} ${device.deviceClass} Device ID: ${device.deviceID}`)
      }
      const PlatformAccessory = this.api.platformAccessory
      const accessory = new PlatformAccessory(device.userDefinedDeviceName, uuid)
      await this.thermostatFirmwareNewAccessory(device, accessory, location)
      accessory.displayName = device.configDeviceName
        ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
        : await this.validateAndCleanDisplayName(device.userDefinedDeviceName, 'userDefinedDeviceName', device.userDefinedDeviceName)
      accessory.context.device = device
      accessory.context.deviceID = device.deviceID
      accessory.context.model = device.deviceModel
      accessory.control = new Thermostats(this, accessory, location, device)
      this.debugLog(`${device.deviceClass} uuid: ${device.deviceID}-${device.deviceClass} (${accessory.UUID})`)
      this.externalOrPlatform(device, accessory)
      this.accessories.push(accessory)
    } else {
      this.debugErrorLog(`Unable to Register new device: ${device.userDefinedDeviceName} ${device.deviceModel} DeviceID: ${device.deviceID}, Check Config to see if DeviceID is being Hidden.`)
    }
  }

  protected async createLeak(location: location, device: resideoDevice & devicesConfig) {
    const uuid = this.api.hap.uuid.generate(`${device.deviceID}-${device.deviceClass}`)
    const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid)

    if (existingAccessory) {
      if (await this.registerDevice(device)) {
        this.infoLog(`Restoring existing accessory from cache: ${existingAccessory.displayName} DeviceID: ${device.deviceID}`)
        existingAccessory.displayName = device.configDeviceName
          ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
          : await this.validateAndCleanDisplayName(device.userDefinedDeviceName, 'userDefinedDeviceName', device.userDefinedDeviceName)
        existingAccessory.context.deviceID = device.deviceID
        existingAccessory.context.model = device.deviceClass
        this.leaksensorFirmwareExistingAccessory(device, existingAccessory)
        this.api.updatePlatformAccessories([existingAccessory])
        existingAccessory.control = new LeakSensor(this, existingAccessory, location, device)
        this.debugLog(`${device.deviceClass} uuid: ${device.deviceID}-${device.deviceClass} (${existingAccessory.UUID})`)
      } else {
        this.unregisterPlatformAccessories(existingAccessory)
      }
    } else if (await this.registerDevice(device)) {
      if (!device.external) {
        this.infoLog(`Adding new accessory: ${device.userDefinedDeviceName} ${device.deviceClass} Device ID: ${device.deviceID}`)
      }
      const PlatformAccessory = this.api.platformAccessory
      const accessory = new PlatformAccessory(device.userDefinedDeviceName, uuid)
      accessory.displayName = device.configDeviceName
        ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
        : await this.validateAndCleanDisplayName(device.userDefinedDeviceName, 'userDefinedDeviceName', device.userDefinedDeviceName)
      accessory.context.device = device
      accessory.context.deviceID = device.deviceID
      accessory.context.model = device.deviceClass
      this.leaksensorFirmwareNewAccessory(device, accessory)
      accessory.control = new LeakSensor(this, accessory, location, device)
      this.debugLog(`${device.deviceClass} uuid: ${device.deviceID}-${device.deviceClass} (${accessory.UUID})`)
      this.externalOrPlatform(device, accessory)
      this.accessories.push(accessory)
    } else {
      this.debugErrorLog(`Unable to Register new device: ${device.userDefinedDeviceName} ${device.deviceType} DeviceID: ${device.deviceID}, Check Config to see if DeviceID is being Hidden.`)
    }
  }

  protected async createValve(location: location, device: resideoDevice & devicesConfig) {
    const uuid = this.api.hap.uuid.generate(`${device.deviceID}-${device.deviceClass}`)

    const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid)

    if (existingAccessory) {
      if (await this.registerDevice(device)) {
        this.infoLog(`Restoring existing accessory from cache: ${existingAccessory.displayName} DeviceID: ${device.deviceID}`)
        existingAccessory.displayName = device.configDeviceName
          ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
          : await this.validateAndCleanDisplayName(device.userDefinedDeviceName, 'userDefinedDeviceName', device.userDefinedDeviceName)
        existingAccessory.context.deviceID = device.deviceID
        existingAccessory.context.model = device.deviceClass
        this.valveFirmwareExistingAccessory(device, existingAccessory)
        this.api.updatePlatformAccessories([existingAccessory])
        existingAccessory.control = new Valve(this, existingAccessory, location, device)
        this.debugLog(`${device.deviceClass} uuid: ${device.deviceID}-${device.deviceClass} (${existingAccessory.UUID})`)
      } else {
        this.unregisterPlatformAccessories(existingAccessory)
      }
    } else if (await this.registerDevice(device)) {
      if (!device.external) {
        this.infoLog(`Adding new accessory: ${device.userDefinedDeviceName} ${device.deviceClass} Device ID: ${device.deviceID}`)
      }
      const PlatformAccessory = this.api.platformAccessory
      const accessory = new PlatformAccessory(device.userDefinedDeviceName, uuid)
      accessory.displayName = device.configDeviceName
        ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
        : await this.validateAndCleanDisplayName(device.userDefinedDeviceName, 'userDefinedDeviceName', device.userDefinedDeviceName)
      accessory.context.device = device
      accessory.context.deviceID = device.deviceID
      accessory.context.model = device.deviceClass
      this.valveFirmwareNewAccessory(device, accessory)
      accessory.control = new Valve(this, accessory, location, device)
      this.debugLog(`${device.deviceClass} uuid: ${device.deviceID}-${device.deviceClass} (${accessory.UUID})`)
      this.externalOrPlatform(device, accessory)
      this.accessories.push(accessory)
    } else {
      this.debugErrorLog(`Unable to Register new device: ${device.userDefinedDeviceName} ${device.deviceType} DeviceID: ${device.deviceID}, Check Config to see if DeviceID is being Hidden.`)
    }
  }

  protected async createRoomSensors(location: location, device: resideoDevice & devicesConfig, group: T9groups, sensorAccessory: sensorAccessory) {
    const uuid = this.api.hap.uuid.generate(`${sensorAccessory.accessoryAttribute.type}-${sensorAccessory.accessoryAttribute.serialNumber}-RoomSensor`)
    const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid)
    const shown = await this.registerDevice(device) && !device.thermostat?.roomsensor?.hide_roomsensor

    if (existingAccessory) {
      if (shown) {
        this.infoLog(`Restoring existing accessory from cache: ${existingAccessory.displayName} Serial Number: ${sensorAccessory.accessoryAttribute.serialNumber}`)
        existingAccessory.displayName = device.configDeviceName
          ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
          : await this.validateAndCleanDisplayName(sensorAccessory.accessoryAttribute.name, 'accessoryAttributeName', sensorAccessory.accessoryAttribute.name)
        existingAccessory.context.deviceID = sensorAccessory.accessoryAttribute.serialNumber
        existingAccessory.context.model = sensorAccessory.accessoryAttribute.model
        this.roomsensorFirmwareExistingAccessory(existingAccessory, sensorAccessory)
        this.api.updatePlatformAccessories([existingAccessory])
        existingAccessory.control = new RoomSensors(this, existingAccessory, location, device, sensorAccessory, group)
        this.debugLog(`${sensorAccessory.accessoryAttribute.type} uuid: ${sensorAccessory.accessoryAttribute.type}-${sensorAccessory.accessoryId}-RoomSensor, (${existingAccessory.UUID})`)
      } else {
        this.unregisterPlatformAccessories(existingAccessory)
      }
    } else if (shown) {
      if (!device.external) {
        this.infoLog(`Adding new accessory: ${sensorAccessory.accessoryAttribute.name} ${sensorAccessory.accessoryAttribute.type} Device ID: ${sensorAccessory.accessoryAttribute.serialNumber}`)
      }
      const PlatformAccessory = this.api.platformAccessory
      const accessory = new PlatformAccessory(sensorAccessory.accessoryAttribute.name, uuid)
      accessory.displayName = device.configDeviceName
        ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
        : await this.validateAndCleanDisplayName(sensorAccessory.accessoryAttribute.name, 'accessoryAttributeName', sensorAccessory.accessoryAttribute.name)
      accessory.context.deviceID = sensorAccessory.accessoryAttribute.serialNumber
      accessory.context.model = sensorAccessory.accessoryAttribute.model
      this.roomsensorFirmwareNewAccessory(accessory, sensorAccessory)
      accessory.control = new RoomSensors(this, accessory, location, device, sensorAccessory, group)
      this.debugLog(`${sensorAccessory.accessoryAttribute.type} uuid: ${sensorAccessory.accessoryAttribute.type}-${sensorAccessory.accessoryId}-RoomSensor, (${accessory.UUID})`)
      this.externalOrPlatform(device, accessory)
      this.accessories.push(accessory)
    } else {
      this.debugErrorLog(`Unable to Register new device: ${sensorAccessory.accessoryAttribute.name} ${sensorAccessory.accessoryAttribute.type} Serial Number: ${sensorAccessory.accessoryAttribute.serialNumber}, Check Config to see if DeviceID is being Hidden.`)
    }
  }

  /**
   * What the UUID of a room thermostat in HomeKit is made from. It was the number
   * of the sensor, which the sensors of two thermostats can share. A room which
   * is in HomeKit with that one keeps it, or it would have to be set up again.
   */
  protected roomThermostatKey(device: resideoDevice & devicesConfig, { accessoryId, accessoryAttribute: { type, serialNumber } }: sensorAccessory): string {
    const oldKey = `${type}-${accessoryId}-RoomSensorThermostat`
    const oldUuid = this.api.hap.uuid.generate(oldKey)
    const old = this.accessories.find(accessory => accessory.UUID === oldUuid)
    // Homebridge does not cache external accessories, so any of them can be in
    // HomeKit already. Old versions did not store the serial number
    const keepsOldKey = old
      ? String(old.context.deviceID ?? serialNumber) === String(serialNumber)
      : device.external
    return keepsOldKey
      ? oldKey
      : `${type}-${serialNumber}-RoomSensorThermostat`
  }

  protected async createRoomSensorThermostat(location: location, device: resideoDevice & devicesConfig, group: T9groups, sensorAccessory: sensorAccessory) {
    const key = this.roomThermostatKey(device, sensorAccessory)
    const uuid = this.api.hap.uuid.generate(key)
    const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid)
    const shown = await this.registerDevice(device) && device.thermostat?.roompriority?.deviceType === 'Thermostat'

    if (existingAccessory) {
      if (shown) {
        this.infoLog(`Restoring existing accessory from cache: ${existingAccessory.displayName} Serial Number: ${sensorAccessory.accessoryAttribute.serialNumber}`)
        existingAccessory.displayName = device.configDeviceName
          ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
          : await this.validateAndCleanDisplayName(sensorAccessory.accessoryAttribute.name, 'accessoryAttributeName', sensorAccessory.accessoryAttribute.name)
        existingAccessory.context.deviceID = sensorAccessory.accessoryAttribute.serialNumber
        existingAccessory.context.model = sensorAccessory.accessoryAttribute.model
        this.roomsensorFirmwareExistingAccessory(existingAccessory, sensorAccessory)
        this.api.updatePlatformAccessories([existingAccessory])
        existingAccessory.control = new RoomSensorThermostat(this, existingAccessory, location, device, sensorAccessory, group)
        this.debugLog(`${sensorAccessory.accessoryAttribute.type} Thermostat uuid: ${key}, (${existingAccessory.UUID})`)
      } else {
        this.unregisterPlatformAccessories(existingAccessory)
      }
    } else if (shown) {
      if (!device.external) {
        this.infoLog(`Adding new accessory: ${sensorAccessory.accessoryAttribute.name} ${sensorAccessory.accessoryAttribute.type} Serial Number: ${sensorAccessory.accessoryAttribute.serialNumber}`)
      }
      const PlatformAccessory = this.api.platformAccessory
      const accessory = new PlatformAccessory(sensorAccessory.accessoryAttribute.name, uuid)
      accessory.displayName = device.configDeviceName
        ? await this.validateAndCleanDisplayName(device.configDeviceName, 'configDeviceName', device.userDefinedDeviceName)
        : await this.validateAndCleanDisplayName(sensorAccessory.accessoryAttribute.name, 'accessoryAttributeName', sensorAccessory.accessoryAttribute.name)
      accessory.context.deviceID = sensorAccessory.accessoryAttribute.serialNumber
      accessory.context.model = sensorAccessory.accessoryAttribute.model
      this.roomsensorFirmwareNewAccessory(accessory, sensorAccessory)
      accessory.control = new RoomSensorThermostat(this, accessory, location, device, sensorAccessory, group)
      this.debugLog(`${sensorAccessory.accessoryAttribute.type} Thermostat uuid: ${key}, (${accessory.UUID})`)
      this.externalOrPlatform(device, accessory)
      this.accessories.push(accessory)
    } else {
      this.debugErrorLog(`Unable to Register new device: ${sensorAccessory.accessoryAttribute.name} ${sensorAccessory.accessoryAttribute.type} Serial Number: ${sensorAccessory.accessoryAttribute.serialNumber}, Check Config to see if DeviceID is being Hidden.`)
    }
  }

  async registerDevice(device: resideoDevice & devicesConfig) {
    let registerDevice: boolean
    this.debugLog(`Device: ${device.userDefinedDeviceName} hide_device: ${device.hide_device}${device.deviceClass === 'Thermostat'
      ? `, hide_roomsensor: ${device.thermostat?.roomsensor?.hide_roomsensor}, roompriority: ${device.thermostat?.roompriority?.deviceType}`
      : ''}`)
    if (!device.thermostat?.roomsensor?.hide_roomsensor && device.deviceClass === 'Thermostat' && !device.hide_device) {
      registerDevice = true
      this.debugSuccessLog(`Device: ${device.userDefinedDeviceName} deviceID: ${device.deviceID}, registerDevice: ${registerDevice}, hide_roomsensor: ${device.thermostat?.roomsensor?.hide_roomsensor}`)
    } else if (device.thermostat?.roompriority?.deviceType) {
      registerDevice = true
      this.debugSuccessLog(`Device: ${device.userDefinedDeviceName} deviceID: ${device.deviceID}, registerDevice: ${registerDevice}, roompriority: ${device.thermostat?.roompriority?.deviceType}`)
    } else if (!device.hide_device) {
      registerDevice = true
      this.debugSuccessLog(`Device: ${device.userDefinedDeviceName} deviceID: ${device.deviceID}, registerDevice: ${registerDevice}`)
    } else {
      registerDevice = false
      this.debugSuccessLog(`Device: ${device.userDefinedDeviceName} deviceID: ${device.deviceID}, registerDevice: ${registerDevice}`)
    }
    if (registerDevice === true) {
      this.debugWarnLog(`Device: ${device.userDefinedDeviceName} will display in HomeKit`)
    } else {
      this.debugErrorLog(`Device: ${device.userDefinedDeviceName} will not display in HomeKit`)
    }
    return registerDevice
  }

  private leaksensorFirmwareNewAccessory(device: resideoDevice & devicesConfig, accessory: PlatformAccessory) {
    if (device.firmware) {
      accessory.context.firmwareRevision = device.firmware
    } else {
      accessory.context.firmwareRevision = this.version
    }
  }

  private leaksensorFirmwareExistingAccessory(device: resideoDevice & devicesConfig, existingAccessory: PlatformAccessory) {
    if (device.firmware) {
      existingAccessory.context.firmwareRevision = device.firmware
    } else {
      existingAccessory.context.firmwareRevision = this.version
    }
  }

  private valveFirmwareNewAccessory(device: resideoDevice & devicesConfig, accessory: PlatformAccessory) {
    if (device.firmware) {
      accessory.context.firmwareRevision = device.firmware
    } else {
      accessory.context.firmwareRevision = this.version
    }
  }

  private valveFirmwareExistingAccessory(device: resideoDevice & devicesConfig, existingAccessory: PlatformAccessory) {
    if (device.firmware) {
      existingAccessory.context.firmwareRevision = device.firmware
    } else {
      existingAccessory.context.firmwareRevision = this.version
    }
  }

  private roomsensorFirmwareNewAccessory(accessory: PlatformAccessory, sensorAccessory: sensorAccessory) {
    if (accessory.context.firmware) {
      accessory.context.firmwareRevision = accessory.context.firmware
    } else {
      accessory.context.firmwareRevision = sensorAccessory.accessoryAttribute.softwareRevision ?? this.version
    }
  }

  private roomsensorFirmwareExistingAccessory(existingAccessory: PlatformAccessory, sensorAccessory: sensorAccessory) {
    if (existingAccessory.context.firmware) {
      existingAccessory.context.firmwareRevision = existingAccessory.context.firmware
    } else {
      existingAccessory.context.firmwareRevision = sensorAccessory.accessoryAttribute.softwareRevision || this.version
    }
  }

  public async thermostatFirmwareNewAccessory(device: resideoDevice & devicesConfig, accessory: PlatformAccessory, location: any) {
    if (device.firmware) {
      accessory.context.firmwareRevision = device.firmware
    } else {
      if (device.deviceModel.startsWith('T9')) {
        try {
          accessory.context.firmwareRevision = await this.getSoftwareRevision(location, device)
        } catch (e: any) {
          this.action = 'Get T9 Firmware Version'
          this.apiError(e)
        }
      } else if (device.deviceModel.startsWith('Round') || device.deviceModel.startsWith('Unknown') || device.deviceModel.startsWith('D6')) {
        accessory.context.firmwareRevision = device.thermostatVersion
      } else {
        accessory.context.firmwareRevision = this.version
      }
    }
  }

  public async thermostatFirmwareExistingAccessory(device: resideoDevice & devicesConfig, existingAccessory: PlatformAccessory, location: any) {
    if (device.firmware) {
      existingAccessory.context.firmwareRevision = device.firmware
    } else {
      if (device.deviceModel.startsWith('T9')) {
        try {
          existingAccessory.context.firmwareRevision = await this.getSoftwareRevision(location, device)
        } catch (e: any) {
          this.action = 'Get T9 Firmware Version'
          this.apiError(e)
        }
      } else if (device.deviceModel.startsWith('Round') || device.deviceModel.startsWith('Unknown') || device.deviceModel.startsWith('D6')) {
        existingAccessory.context.firmwareRevision = device.thermostatVersion
      } else {
        existingAccessory.context.firmwareRevision = this.version
      }
    }
  }

  public async externalOrPlatform(device: resideoDevice & devicesConfig, accessory: PlatformAccessory) {
    if (device.external) {
      this.warnLog(`${accessory.displayName} External Accessory Mode`)
      this.externalAccessory(accessory)
    } else {
      this.debugLog(`${accessory.displayName} External Accessory Mode: ${device.external}`)
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
    }
  }

  public async externalAccessory(accessory: PlatformAccessory) {
    this.api.publishExternalAccessories(PLUGIN_NAME, [accessory])
  }

  public unregisterPlatformAccessories(existingAccessory: PlatformAccessory) {
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existingAccessory])
    this.warnLog(`Removing existing accessory from cache: ${existingAccessory.displayName}`)
  }

  apiError(e: any) {
    if (e.message.includes('400')) {
      this.errorLog(`Failed to ${this.action}: Bad Request`)
      this.debugLog('The client has issued an invalid request. This is commonly used to specify validation errors in a request payload.')
    } else if (e.message.includes('401')) {
      this.errorLog(`Failed to ${this.action}: Unauthorized Request`)
      this.debugLog('Authorization for the API is required, but the request has not been authenticated.')
    } else if (e.message.includes('403')) {
      this.errorLog(`Failed to ${this.action}: Forbidden Request`)
      this.debugLog('The request has been authenticated but does not have appropriate permissions, or a requested resource is not found.')
    } else if (e.message.includes('404')) {
      this.errorLog(`Failed to ${this.action}: Request Not Found`)
      this.debugLog('Specifies the requested path does not exist.')
    } else if (e.message.includes('406')) {
      this.errorLog(`Failed to ${this.action}: Request Not Acceptable`)
      this.debugLog('The client has requested a MIME type via the Accept header for a value not supported by the server.')
    } else if (e.message.includes('415')) {
      this.errorLog(`Failed to ${this.action}: Unsupported Request Header`)
      this.debugLog('The client has defined a contentType header that is not supported by the server.')
    } else if (e.message.includes('422')) {
      this.errorLog(`Failed to ${this.action}: Unprocessable Entity`)
      this.debugLog('The client has made a valid request, but the server cannot process it. This is often used for APIs for which certain limits have been exceeded.')
    } else if (e.message.includes('429')) {
      this.errorLog(`Failed to ${this.action}: Too Many Requests`)
      this.debugLog('The client has exceeded the number of requests allowed for a given time window.')
    } else if (e.message.includes('500')) {
      this.errorLog(`Failed to ${this.action}: Internal Server Error`)
      this.debugLog('An unexpected error on the SmartThings servers has occurred. These errors should be rare.')
    } else {
      this.errorLog(`Failed to ${this.action}`)
    }
    this.debugErrorLog(`Failed to ${this.action}, Error Message: ${JSON.stringify(e.message)}`)
  }

  async statusCode(statusCode: number, action: string): Promise<void> {
    switch (statusCode) {
      case 200:
        this.debugLog(`Standard Response, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 400:
        this.errorLog(`Bad Request, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 401:
        this.errorLog(`Unauthorized, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 404:
        this.errorLog(`Not Found, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 429:
        this.errorLog(`Too Many Requests, statusCode: ${statusCode}, Action: ${action}`)
        break
      case 500:
        this.errorLog(`Internal Server Error (Meater Server), statusCode: ${statusCode}, Action: ${action}`)
        break
      default:
        this.infoLog(`Unknown statusCode: ${statusCode}, Report Bugs Here: https://bit.ly/homebridge-resideo-bug-report. Action: ${action}`)
    }
  }

  async getPlatformLogSettings() {
    // `debugMode` was worked out here by looking for `-D` in the plugin's own
    // process arguments. That is right in the main Homebridge process and wrong
    // in a child bridge, which only receives `-D` when that bridge has its own
    // debug setting turned on - so with debug enabled globally the plugin
    // decided debug was off and printed nothing.
    //
    // Nothing needs deciding: 'debugMode' routes debug lines to Homebridge's
    // own debug logger, which prints them only when debug is actually on, in
    // either kind of process. An explicit `logging` in the config still wins.
    this.platformLogging = (this.config.options?.logging === 'debug' || this.config.options?.logging === 'standard'
      || this.config.options?.logging === 'none')
      ? this.config.options.logging
      : 'debugMode'
    // 'default' (what the config UI saves) is not one of the three above, so it
    // lands on 'debugMode' exactly as an empty or missing value does.
    const logging = this.config.options?.logging && this.config.options.logging !== 'default'
      ? 'Platform Config'
      : 'Default'
    await this.debugLog(`Using ${logging} Logging: ${this.platformLogging}`)
  }

  async getPlatformRateSettings() {
    // RefreshRate
    this.platformRefreshRate = this.config.options?.refreshRate ? this.config.options.refreshRate : undefined
    const refreshRate = this.config.options?.refreshRate ? 'Using Platform Config refreshRate' : 'Platform Config refreshRate Not Set'
    await this.debugLog(`${refreshRate}: ${this.platformRefreshRate}`)
    // UpdateRate
    // PushRate
    this.platformPushRate = this.config.options?.pushRate ? this.config.options.pushRate : undefined
    const pushRate = this.config.options?.pushRate ? 'Using Platform Config pushRate' : 'Platform Config pushRate Not Set'
    await this.debugLog(`${pushRate}: ${this.platformPushRate}`)
    // MaxRetries
    this.platformMaxRetries = this.config.options?.maxRetries ? this.config.options.maxRetries : undefined
    const maxRetries = this.config.options?.maxRetries ? 'Using Platform Config maxRetries' : 'Platform Config maxRetries Not Set'
    await this.debugLog(`${maxRetries}: ${this.platformMaxRetries}`)
    // DelayBetweenRetries
    this.platformDelayBetweenRetries = this.config.options?.delayBetweenRetries ? this.config.options.delayBetweenRetries : undefined
    const delayBetweenRetries = this.config.options?.delayBetweenRetries ? 'Using Platform Config delayBetweenRetries' : 'Platform Config delayBetweenRetries Not Set'
    await this.debugLog(`${delayBetweenRetries}: ${this.platformDelayBetweenRetries}`)
  }

  async getPlatformConfigSettings() {
    if (this.config.options) {
      const platformConfig: ResideoPlatformConfig = {
        platform: 'Resideo',
      }
      platformConfig.logging = this.config.options.logging ? this.config.options.logging : undefined
      platformConfig.refreshRate = this.config.options.refreshRate ? this.config.options.refreshRate : undefined
      platformConfig.pushRate = this.config.options.pushRate ? this.config.options.pushRate : undefined
      platformConfig.maxRetries = this.config.options.maxRetries ? this.config.options.maxRetries : undefined
      platformConfig.delayBetweenRetries = this.config.options.delayBetweenRetries ? this.config.options.delayBetweenRetries : undefined
      if (Object.entries(platformConfig).length !== 0) {
        await this.debugLog(`Platform Config: ${JSON.stringify(platformConfig)}`)
      }
      this.platformConfig = platformConfig
    }
  }

  /**
   * Asynchronously retrieves the version of the plugin from the package.json file.
   *
   * This method reads the package.json file located in the parent directory,
   * parses its content to extract the version, and logs the version using the debug logger.
   * The extracted version is then assigned to the `version` property of the class.
   *
   * @returns {Promise<void>} A promise that resolves when the version has been retrieved and logged.
   */
  async getVersion(): Promise<void> {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'))
    this.debugLog(`Plugin Version: ${version}`)
    this.version = version
  }

  /**
   * Validate and clean a string value for a Name Characteristic.
   * @param displayName - The display name of the accessory.
   * @param name - The name of the characteristic.
   * @param value - The value to be validated and cleaned.
   * @returns The cleaned string value.
   */
  async validateAndCleanDisplayName(displayName: string, name: string, value: string): Promise<string> {
    if (this.config.options?.allowInvalidCharacters) {
      return value
    } else {
      const validPattern = /^[\p{L}\p{N}][\p{L}\p{N} ']*[\p{L}\p{N}]$/u
      const invalidCharsPattern = /[^\p{L}\p{N} ']/gu
      const invalidStartEndPattern = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu

      if (typeof value === 'string' && !validPattern.test(value)) {
        this.warnLog(`WARNING: The accessory '${displayName}' has an invalid '${name}' characteristic ('${value}'). Please use only alphanumeric, space, and apostrophe characters. Ensure it starts and ends with an alphabetic or numeric character, and avoid emojis. This may prevent the accessory from being added in the Home App or cause unresponsiveness.`)

        // Remove invalid characters
        if (invalidCharsPattern.test(value)) {
          const before = value
          this.warnLog(`Removing invalid characters from '${name}' characteristic, if you feel this is incorrect,  please enable \'allowInvalidCharacter\' in the config to allow all characters`)
          value = value.replace(invalidCharsPattern, '')
          this.warnLog(`${name} Before: '${before}' After: '${value}'`)
        }

        // Ensure it starts and ends with an alphanumeric character
        if (invalidStartEndPattern.test(value)) {
          const before = value
          this.warnLog(`Removing invalid starting or ending characters from '${name}' characteristic, if you feel this is incorrect, please enable \'allowInvalidCharacter\' in the config to allow all characters`)
          value = value.replace(invalidStartEndPattern, '')
          this.warnLog(`${name} Before: '${before}' After: '${value}'`)
        }
      }

      return value
    }
  }

  /**
   * If device level logging is turned on, log to log.warn
   * Otherwise send debug logs to log.debug
   */
  async infoLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      this.log.info(String(...log))
    }
  }

  async successLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      this.log.success(String(...log))
    }
  }

  async debugSuccessLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      if (this.platformLogging === 'debugMode') {
        this.log.debug(String(...log))
      } else if (this.platformLogging === 'debug') {
        this.log.success('[DEBUG]', String(...log))
      }
    }
  }

  async warnLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      this.log.warn(String(...log))
    }
  }

  async debugWarnLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      if (this.platformLogging === 'debugMode') {
        this.log.debug(String(...log))
      } else if (this.platformLogging === 'debug') {
        this.log.warn('[DEBUG]', String(...log))
      }
    }
  }

  async errorLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      this.log.error(String(...log))
    }
  }

  async debugErrorLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      if (this.platformLogging === 'debugMode') {
        this.log.debug(String(...log))
      } else if (this.platformLogging === 'debug') {
        this.log.error('[DEBUG]', String(...log))
      }
    }
  }

  async debugLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      if (this.platformLogging === 'debugMode') {
        this.log.debug(String(...log))
      } else if (this.platformLogging === 'debug') {
        this.log.info('[DEBUG]', String(...log))
      }
    }
  }

  /**
   * ⚠️ True in a normal install, because 'debugMode' means "let Homebridge
   * decide" rather than "debug is on". Only ever gate 'log.debug' on this.
   *
   * Gating 'log.warn', 'log.error' or 'log.success' on it prints those lines to
   * everyone, since Homebridge shows those levels whatever its debug setting -
   * which is exactly what happened to three of the helpers above (#243).
   */
  async loggingIsDebug(): Promise<boolean> {
    return this.platformLogging === 'debugMode' || this.platformLogging === 'debug'
  }

  async enablingPlatformLogging(): Promise<boolean> {
    return this.platformLogging === 'debugMode' || this.platformLogging === 'debug' || this.platformLogging === 'standard'
  }
}

/** Whether Resideo answered and said no, which it will do again the next time */
function isRefusal(error: { status?: number }): boolean {
  return error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408
}
