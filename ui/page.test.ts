import { flushPromises, openPage } from '@bwp91/plugin-ui-kit/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ui from './main.js'
import sample from './sample.js'

const loginWindow = {
  close: vi.fn(),
}
const openWindow = vi.fn<(url: string) => any>(() => loginWindow)
const setLogin = vi.fn<(body: any) => any>(() => ({ status: 'ok' }))
const startServer = vi.fn(() => ({ status: 'ok', token: 'login-token' }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('open', openWindow)
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

function open(data = {}) {
  return openPage(ui, {
    ...sample,
    requests: { 'Set Resideo Login': setLogin, 'Start Resideo Login Server': startServer },
    ...data,
  }, 'Resideo')
}

async function openDevices(data = {}) {
  const opened = await open(data)
  await opened.click('My Devices')
  return opened
}

describe('the settings page', () => {
  it('keeps all settings as they were when a user looks around and saves', async () => {
    const { click, host } = await open()
    for (const { label } of [...ui.tabs, ui.tabs[0], ui.tabs[1]]) {
      await click(label)
    }
    expect(host.save()).toEqual([
      { platform: 'Resideo', ...sample.config },
    ])
    // A second one on the same port would stop the whole server of the page
    expect(startServer).toHaveBeenCalledTimes(1)
  })

  it('tells a new user how to get a key, and goes on to the account', async () => {
    const { click, host, page, text } = await open({ config: undefined })
    expect(text()).toContain('Create New App')
    expect((page.find('input[aria-label="Callback URL"]').element as HTMLInputElement).value).toBe('http://localhost:8585/auth')
    await click('Continue →')
    expect(text()).toContain('Consumer Key')
    expect(text()).toContain('How to get a key and secret')
    expect(text()).toContain('Link Account →')
    expect(host.save()).toEqual([
      { platform: 'Resideo', name: 'Resideo' },
    ])
  })
})

describe('the account', () => {
  it('sends the key and secret through Homebridge, and not in the address of the login', async () => {
    const { page } = await open()
    await page.find('#consumer-key').setValue('new&key')
    await page.find('form').trigger('submit')

    const address = openWindow.mock.calls[0][0]
    const attempt = new URL(address).searchParams.get('attempt')
    expect(attempt).toMatch(/^\d+$/)
    expect(address).toBe(`http://localhost:8585/start?attempt=${attempt}&host=localhost&token=login-token`)
    expect(setLogin.mock.calls).toEqual([
      [
        { attempt, key: 'new&key', secret: 'my-secret' },
      ],
    ])
  })

  it('asks for both values', async () => {
    const { page, text } = await open()
    await page.find('#consumer-secret').setValue('')
    await page.find('form').trigger('submit')
    expect(text()).toContain('Please enter both values')
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('saves the new login right away, with all other changes, also when another tab is open', async () => {
    const { click, host, page, text } = await open()
    await page.find('form').trigger('submit')
    await click('Settings')
    host.typeInForm(config => config.options.refreshRate = 300)
    host.dispatchEvent(new MessageEvent('creds-received', {
      data: {
        key: 'k',
        secret: 's',
        access: 'a',
        refresh: 'r',
      },
    }))
    await flushPromises()
    expect(loginWindow.close).toHaveBeenCalled()
    expect(host.saved).toEqual([
      {
        platform: 'Resideo',
        ...sample.config,
        credentials: {
          consumerKey: 'k',
          consumerSecret: 's',
          accessToken: 'a',
          refreshToken: 'r',
        },
        options: { ...sample.config.options, refreshRate: 300 },
      },
    ])
    await click('Account')
    expect(text()).toContain('Config saved, please close this window and restart Homebridge')
  })

  it('changes nothing when the login gives no tokens', async () => {
    const { host } = await open()
    host.dispatchEvent(new MessageEvent('creds-received', {
      data: { key: 'k', secret: 's' },
    }))
    await flushPromises()
    expect(host.blocks[0].credentials).toEqual(sample.config.credentials)
    expect(host.toasts.at(-1)!.type).toBe('error')
  })

  it('really takes the login out of the settings when it is unlinked', async () => {
    const { click, host, page, text } = await open()
    await click('Unlink Account →')
    expect(host.saved).toEqual([
      { platform: 'Resideo', ...sample.config, credentials: undefined },
    ])
    expect(host.saved[0]).not.toHaveProperty('credentials')
    expect((page.find('#consumer-key').element as HTMLInputElement).value).toBe('')
    expect(text()).not.toContain('Unlink Account')
    expect(text()).toContain('Link Account →')
  })

  it('says so when the login server did not start', async () => {
    const { host } = await open({ requests: {} })
    expect(host.toasts).toEqual([
      { type: 'error', message: 'Not Found: Start Resideo Login Server', title: 'HTTP Server Not Started' },
    ])
  })
})

describe('the devices', () => {
  it('show their details', async () => {
    const { choose, text } = await openDevices()
    await choose('Device', 'Hallway')
    expect(text()).toContain('Device IDLCC-1')
    expect(text()).toContain('ModelT9-T10')
    expect(text()).toContain('Firmware Version02.10.22')
  })

  // The settings form needs the device class to show the thermostat settings, and lists it as required
  it('are added with their class, which a room sensor does not have', async () => {
    const { click, host } = await openDevices()
    await click('Add all devices to the config')
    expect(host.save()[0].options).toEqual({
      refreshRate: 120,
      devices: [
        ...sample.config.options.devices,
        { deviceID: 'serial-1', configDeviceName: 'Bedroom Sensor' },
        { deviceID: 'LCC-1', configDeviceName: 'Hallway', deviceClass: 'Thermostat' },
      ],
    })
  })

  it('can be removed right after they were added, without a question', async () => {
    const { choose, click, host } = await openDevices()
    await choose('Device', 'Hallway')
    await click('Add this device to the config')
    await click('Remove this device from the config')
    expect(host.save()).toEqual([
      { platform: 'Resideo', ...sample.config },
    ])
  })

  it('hide with hide_device', async () => {
    const { choose, click, host } = await openDevices()
    await choose('Device', 'Bedroom Sensor')
    await click('Hide this device from HomeKit')
    expect(host.save()[0].options.devices[1]).toEqual({
      deviceID: 'serial-1',
      configDeviceName: 'Bedroom Sensor',
      hide_device: true,
    })
  })
})
