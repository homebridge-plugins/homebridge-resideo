import type { AddressInfo } from 'node:net'

import type { NativeHttpClient as Client } from './http-client.js'

import { createServer } from 'node:http'

import { afterEach, describe, expect, it } from 'vitest'

import { NativeHttpClient } from './http-client.js'

let close: () => void

afterEach(() => close())

/** A client with an API key, and a server which always gives this answer */
async function answering(status: number, body: string): Promise<{ client: Client, url: string }> {
  const server = createServer((_req, res) => {
    res.writeHead(status)
    res.end(body)
  })
  close = () => server.close()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    client: new NativeHttpClient(() => ({
      params: { apikey: 'my-secret-key' },
    })),
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/devices`,
  }
}

describe('an answer which is not json', () => {
  it('gives an error without the api key, as the error goes to the log', async () => {
    const { client, url } = await answering(502, '<html>Bad gateway</html>')

    const error: any = await client.get(url).catch(e => e)

    expect(error).toBeInstanceOf(Error)
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toContain('my-secret-key')
  })

  it('still says which status it had and where it came from', async () => {
    const { client, url } = await answering(502, '<html>Bad gateway</html>')

    await expect(client.get(url)).rejects.toMatchObject({
      message: expect.stringContaining('/v2/devices (status code 502)'),
      status: 502,
    })
  })
})

describe('a server which never answers', () => {
  it('gives an error instead of waiting for ever', async () => {
    const server = createServer(() => {})
    close = () => server.close()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/locations`

    await expect(new NativeHttpClient().get(url, { timeout: 50 })).rejects.toThrow('/v2/locations within 0.05 seconds')
  })
})
