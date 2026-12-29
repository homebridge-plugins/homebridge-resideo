/**
 * Runs the settings page's own script against a small stand-in for the browser,
 * so its buttons are tested as a user presses them.
 */
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

import { describe, expect, it, vi } from 'vitest'

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]

function fakeElement() {
  const listeners: Record<string, (event: unknown) => unknown> = {}
  return {
    dataset: {},
    style: {},
    value: '',
    classList: {
      add: () => {},
      remove: () => {},
    },
    add: () => {},
    setAttribute: () => {},
    addEventListener: (event: string, listener: (event: unknown) => unknown) => {
      listeners[event] = listener
    },
    click: () => listeners.click({}),
  }
}

/** Open the Devices tab with these cached accessories, and select the first. */
async function openDevicesTab(accessories: any[]) {
  const ids = [
    ...html.matchAll(/ id="(\w+)"/g),
  ].map(match => match[1])
  const elements = Object.fromEntries(ids.map(id => [
    id,
    fakeElement(),
  ]))
  let config: any[] = [
    { name: 'Resideo' },
  ]
  const request = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ token: 'login-token' }))
  const open = vi.fn()
  const homebridge = {
    getPluginConfig: async () => structuredClone(config),
    updatePluginConfig: async (blocks: any[]) => {
      config = structuredClone(blocks)
    },
    getCachedAccessories: async () => accessories,
    request,
    addEventListener: () => {},
    showSpinner: () => {},
    hideSpinner: () => {},
    showSchemaForm: () => {},
    hideSchemaForm: () => {},
    toast: {
      success: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    },
  }
  // The browser exposes every element id as a global, which the page relies on
  runInContext(script, createContext({
    ...elements,
    homebridge,
    document: {
      getElementById: (id: string) => elements[id],
      createElement: fakeElement,
    },
    window: {
      location: { hostname: 'localhost' },
      top: {
        outerWidth: 1000,
        outerHeight: 1000,
        screenX: 0,
        screenY: 0,
      },
      open,
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  }))
  await new Promise(resolve => setImmediate(resolve))
  await elements.menuDevices.click()
  await new Promise(resolve => setImmediate(resolve))
  elements.deviceSelect.value = accessories[0]?.UUID
  return {
    click: (id: string) => elements[id].click(),
    devices: () => config[0].options?.devices,
    toast: homebridge.toast,
    elements,
    request,
    open,
  }
}

const thermostat = {
  UUID: 'uuid-1',
  displayName: 'Hallway',
  context: {
    deviceID: 'LCC-1',
    device: { deviceID: 'LCC-1', deviceClass: 'Thermostat' },
  },
}

const roomSensor = {
  UUID: 'uuid-2',
  displayName: 'Bedroom Sensor',
  context: { deviceID: 'serial-1' },
}

describe('devices tab', () => {
  // The settings form needs the device class to show the thermostat settings,
  // and lists it as required
  it('saves the device class when a device is added', async () => {
    const page = await openDevicesTab([thermostat])
    await page.click('deviceConfigBtn')

    expect(page.toast.error).not.toHaveBeenCalled()
    expect(page.devices()).toEqual([
      { deviceID: 'LCC-1', configDeviceName: 'Hallway', deviceClass: 'Thermostat' },
    ])
  })

  it('leaves the device class out for a room sensor, which has none', async () => {
    const page = await openDevicesTab([roomSensor])
    await page.click('addAllBtn')

    expect(page.devices()).toEqual([
      { deviceID: 'serial-1', configDeviceName: 'Bedroom Sensor' },
    ])
  })

  it('removes a device it just added without warning about extra settings', async () => {
    const page = await openDevicesTab([thermostat])
    await page.click('deviceConfigBtn')
    await page.click('deviceConfigBtn')

    expect(page.devices()).toBeUndefined()
  })
})

describe('account tab', () => {
  // The address goes over the network without encryption, and stays in the browser history
  it('sends the key and secret through Homebridge, and not in the address of the login', async () => {
    const page = await openDevicesTab([])
    page.elements.inputConsumerKey.value = 'my-key'
    page.elements.inputConsumerSecret.value = 'my-secret'

    await page.click('linkButton')

    const address = String(page.open.mock.calls[0][0])
    const attempt = new URL(address).searchParams.get('attempt')
    expect(address).toBe(`http://localhost:8585/start?attempt=${attempt}&host=localhost&token=login-token`)
    expect(page.request).toHaveBeenCalledWith('Set Resideo Login', { attempt, key: 'my-key', secret: 'my-secret' })
  })
})
