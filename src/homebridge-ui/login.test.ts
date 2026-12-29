import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuthorizeURL, TokenURL } from '../settings.js'

const requests: Record<string, (body?: unknown) => Promise<any>> = {}
const pushEvent = vi.fn()

vi.mock('@homebridge/plugin-ui-utils', () => ({
  HomebridgePluginUiServer: class {
    pushEvent = pushEvent
    ready() {}
    onRequest(path: string, handler: (body?: unknown) => Promise<any>) {
      requests[path] = handler
    }
  },
}))

const realFetch = globalThis.fetch
const page = readFileSync(join(import.meta.dirname, 'public/index.html'), 'utf8')

let server: Server
let base: string
let token: string

/** Open an address like a browser, but without following it to Resideo */
const open = (path: string, headers = {}) => realFetch(`${base}${path}`, { redirect: 'manual', headers })

const openLogin = (host: string, withToken = token, attempt = '1') => open(`/start?attempt=${attempt}&host=${encodeURIComponent(host)}&token=${withToken}`)

const sendKeys = (attempt = '1', key = 'key', secret = 'secret') => requests['Set Resideo Login']({ attempt, key, secret })

/** What the settings page does when somebody links the account */
async function start(host: string, withToken = token) {
  await sendKeys()
  return await openLogin(host, withToken)
}

beforeAll(async () => {
  // The same server, on a port which is free
  const createServer = http.createServer
  vi.spyOn(http, 'createServer').mockImplementation(((handler: any) => {
    server = createServer(handler)
    return {
      listen: vi.fn(),
      close: vi.fn(),
    }
  }) as any)
  vi.useFakeTimers({
    toFake: ['setTimeout'],
  })
  await import('./server.js')
  token = (await requests['Start Resideo Login Server']()).token
  vi.useRealTimers()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

beforeEach(() => {
  pushEvent.mockClear()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'access', refresh_token: 'refresh' }))))
})

afterAll(() => {
  server.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the login server', () => {
  it.each([
    'homebridge.local',
    '192.168.1.20',
    '[fe80::1]',
  ])('links the account for the settings page at %s', async (host) => {
    const started = await start(host)
    const address = started.headers.get('location')!
    expect(started.status).toBe(302)
    expect(address.startsWith(AuthorizeURL)).toBe(true)
    expect(new URL(address).searchParams.get('redirect_uri')).toBe(`http://${host}:8585/auth`)
    expect(new URL(address).searchParams.get('client_id')).toBe('key')

    const cookie = started.headers.get('set-cookie')!.split(';')[0]
    const linked = await open('/auth?code=code', { cookie: `other=1; ${cookie}` })

    expect(await linked.text()).toContain('Success')
    expect(fetch).toHaveBeenCalledWith(TokenURL, expect.anything())
    expect(pushEvent).toHaveBeenCalledWith('creds-received', {
      key: 'key',
      secret: 'secret',
      access: 'access',
      refresh: 'refresh',
    })
  })

  it('does not put a script from the address into the page', async () => {
    const answer = await start('x\');alert(1)//</script>')

    expect(answer.status).toBe(403)
    expect(await answer.text()).not.toContain('alert')
  })

  it('refuses a start which is not from the settings page', async () => {
    for (const wrong of ['', 'guess']) {
      const answer = await start('homebridge.local', wrong)

      expect(answer.status).toBe(403)
      expect(answer.headers.get('location')).toBeNull()
      expect(answer.headers.get('set-cookie')).toBeNull()
    }
  })

  it('refuses an account from a browser which did not start here', async () => {
    const answer = await open('/auth?code=code')

    expect(answer.status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
    expect(pushEvent).not.toHaveBeenCalled()
  })

  it('waits for the key and secret when the window opens first', async () => {
    await sendKeys('1', 'old', 'old')
    const started = openLogin('homebridge.local', token, '2')
    await new Promise(resolve => setTimeout(resolve, 200))
    await sendKeys('2', 'k+y', 's&cret')

    const answer = await started
    expect(new URL(answer.headers.get('location')!).searchParams.get('client_id')).toBe('k+y')
    await open('/auth?code=code', { cookie: answer.headers.get('set-cookie')!.split(';')[0] })
    expect(vi.mocked(fetch).mock.calls[0][1]!.headers).toMatchObject({
      Authorization: `Basic ${Buffer.from('k+y:s&cret').toString('base64')}`,
    })
  })

  it('says what to do when there is no key', async () => {
    const answer = await openLogin('homebridge.local', token, '')

    expect(answer.status).toBe(400)
    expect(await answer.text()).toContain('start again')
  })

  it('gets the token from the settings page', () => {
    expect(page).toContain('loginToken = (await homebridge.request(\'Start Resideo Login Server\')).token')
    expect(page).toContain('\'&token=\' + loginToken')
  })
})
