import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'

/* eslint-disable no-console */
import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils'

import { AuthorizeURL, TokenURL } from '../settings.js'

interface CustomRequestResponse {
  status: string
  token?: string
  data?: any
}

/** What the settings page gives before it opens the login window */
interface Login {
  /** The same as in the address of that window, to know which login it is for */
  attempt: string
  key: string
  secret: string
}

/** How long the login window waits for the key and secret, as they come another way */
const LOGIN_WAIT_MS = 10000

/**
 * Escape text that is about to be written into the setup page.
 *
 * The failure messages come from Resideo, so they are not ours to trust with
 * raw HTML.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Whether this is only the name or address of a computer, as it becomes part of a web address */
function isHost(value: string | null): value is string {
  return /^(?:[\w.-]+|\[[\da-f:.]+\])$/i.test(value ?? '')
}

export class PluginUiServer extends HomebridgePluginUiServer {
  public key!: string
  public secret!: string
  public hostname!: string
  /**
   * Everyone in the network can reach the login server, but only the settings
   * page gets this. The browser keeps it in a cookie while Resideo asks for the
   * login, so nobody else can link another account.
   */
  private readonly loginToken = randomUUID()

  private login?: Login

  constructor() {
    super()
    // Not in the address of the login window: that goes over the network without
    // encryption, and stays in the history of the browser
    this.onRequest('Set Resideo Login', (login: Login): CustomRequestResponse => {
      this.login = login
      return { status: 'ok' }
    })
    this.onRequest('Start Resideo Login Server', (): CustomRequestResponse | Promise<CustomRequestResponse> => {
      const runningServer = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url ?? '', 'http://localhost')
          const action = reqUrl.pathname.replace('/', '')
          const query = reqUrl.searchParams
          const cookie = `resideo-login=${this.loginToken}`
          const isAllowed = action === 'start'
            ? query.get('token') === this.loginToken && isHost(query.get('host'))
            : action !== 'auth' || req.headers.cookie?.split('; ').includes(cookie)
          if (!isAllowed) {
            res.writeHead(403, { 'Content-Type': 'text/html' })
            res.end('This login was not started from the plugin settings.<br><br>Close this window and start again')
            return
          }
          if (action !== 'start') {
            res.writeHead(200, { 'Content-Type': 'text/html' })
          }
          switch (action) {
            case 'start': {
              const login = await this.loginFor(query.get('attempt'))
              if (!login) {
                res.writeHead(400, { 'Content-Type': 'text/html' })
                res.end('The plugin settings did not send the consumer key and secret.<br><br>Close this window, reload the plugin settings and start again')
                break
              }
              this.key = login.key
              this.secret = login.secret
              this.hostname = query.get('host') as string
              const redirectUrl = `http://${this.hostname}:8585/auth`
              const authUrl = `${AuthorizeURL}response_type=code&appSelect=1&redirect_uri=${encodeURI(redirectUrl)}&client_id=${encodeURIComponent(this.key)}`
              res.writeHead(302, {
                'Location': authUrl,
                'Set-Cookie': `${cookie}; HttpOnly; SameSite=Lax; Path=/`,
              })
              res.end()
              break
            }
            case 'auth': {
              if (query.get('code')) {
                const code = query.get('code') as string
                const auth = Buffer.from(`${this.key}:${this.secret}`).toString('base64')
                try {
                  // Exchanged with fetch rather than by shelling out to curl:
                  // curl is not present on every install, it validates against
                  // the system CA store rather than the one Node ships, and
                  // building a shell command by hand means anything arriving in
                  // the query string ends up inside that command.
                  const tokenResponse = await fetch(TokenURL, {
                    method: 'POST',
                    headers: {
                      'Authorization': `Basic ${auth}`,
                      'Accept': 'application/json',
                      'Content-Type': 'application/x-www-form-urlencoded',
                    },
                    body: new URLSearchParams({
                      grant_type: 'authorization_code',
                      code,
                      redirect_uri: `http://${this.hostname}:8585/auth`,
                    }),
                  })

                  const response = await tokenResponse.json() as {
                    access_token?: string
                    refresh_token?: string
                    error?: string
                    error_description?: string
                  }

                  if (response.access_token) {
                    this.pushEvent('creds-received', {
                      key: this.key,
                      secret: this.secret,
                      access: response.access_token,
                      refresh: response.refresh_token,
                    })
                    res.end('Success. You can close this window now.')
                  } else {
                    // Report only what Resideo said went wrong. The request
                    // carries the consumer secret, so the request itself must
                    // never be echoed back to the page.
                    const reason = response.error_description ?? response.error ?? `unexpected response (HTTP ${tokenResponse.status})`
                    res.end(`<strong>Could not get a token:</strong><br>${escapeHtml(reason)}<br><br>Close this window and start again`)
                  }
                } catch (err) {
                  const reason = err instanceof Error
                    ? err.message
                    : String(err)
                  res.end(`<strong>An error occurred:</strong><br>${escapeHtml(reason)}<br><br>Close this window and start again`)
                }
              } else {
                res.end('<strong>An error occurred:</strong><br>no code received<br><br>Close this window and start again')
              }
              break
            }
            default: {
              // should never happen
              res.end('welcome to the server')
              break
            }
          }
        } catch (err) {
          // Only the message: the error itself can hold the address, with the code for the login in it
          console.log(err instanceof Error
            ? err.message
            : String(err))
          res.end()
        }
      })
      runningServer.listen(8585, (err?: Error) => {
        if (err) {
          console.log(err)
        } else {
          console.log('Server is running')
        }
      })

      setTimeout(() => {
        runningServer.close()
      }, 300000)

      return { status: 'ok', token: this.loginToken }
    })

    /*
      A native method getCachedAccessories() was introduced in config-ui-x v4.37.0
      The following is for users who have a lower version of config-ui-x
    */

    this.onRequest('/getCachedAccessories', async (): Promise<CustomRequestResponse> => {
      try {
        // Define the plugin and create the array to return
        const plugin = '@homebridge-plugins/homebridge-resideo'
        const devicesToReturn: any[] = []

        // The path and file of the cached accessories
        const accFile = `${this.homebridgeStoragePath}/accessories/cachedAccessories`

        // Check the file exists
        if (fs.existsSync(accFile)) {
          // Read the cached accessories file
          const cachedAccessoriesData = await fs.promises.readFile(accFile, 'utf8')

          // Parse the JSON
          const cachedAccessories: any[] = JSON.parse(cachedAccessoriesData)

          // We only want the accessories for this plugin
          cachedAccessories
            .filter((accessory: any) => accessory.plugin === plugin)
            .forEach((accessory: any) => devicesToReturn.push(accessory))
        }

        // Return the array
        return { status: 'ok', data: devicesToReturn }
      } catch (err) {
        // Just return an empty accessory list in case of any errors
        return { status: 'error', data: [] }
      }
    })
    this.ready()
  }

  /** The key and secret for this login window, which can open before they are here */
  private async loginFor(attempt: string | null): Promise<Login | undefined> {
    if (!attempt) {
      return undefined
    }
    const end = Date.now() + LOGIN_WAIT_MS
    while (this.login?.attempt !== attempt) {
      if (Date.now() > end) {
        return undefined
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return this.login.key && this.login.secret
      ? this.login
      : undefined
  }
}

(() => new PluginUiServer())()
