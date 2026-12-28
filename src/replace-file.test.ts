import type { API, Logging } from 'homebridge'

import fs, { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ResideoPlatform } from './Platform.HAP.js'
import { replaceFile } from './replace-file.js'

vi.mock('node:fs', async (original) => {
  const real = await original<typeof fs>()
  const mocked = {
    ...real,
    renameSync: vi.fn(real.renameSync),
  }
  return { ...mocked, default: mocked }
})

let folder: string
let config: string

const read = () => JSON.parse(readFileSync(config, 'utf8'))

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'resideo-config-'))
  config = join(folder, 'config.json')
  writeFileSync(config, JSON.stringify({
    bridge: { name: 'Homebridge' },
    platforms: [
      {
        platform: 'Resideo',
        credentials: { consumerKey: 'key', refreshToken: 'old' },
      },
    ],
  }))
})

afterEach(() => {
  vi.mocked(fs.renameSync).mockClear()
  rmSync(folder, { recursive: true, force: true })
})

it('saves a new refresh token through a temporary file', async () => {
  const platform = new ResideoPlatform({
    debug: vi.fn(),
    error: vi.fn(),
  } as unknown as Logging, {
    platform: 'Resideo',
    credentials: { consumerKey: 'key', refreshToken: 'old' },
  } as any, {
    on: vi.fn(),
    user: {
      configPath: () => config,
    },
  } as unknown as API)

  await platform.updateRefreshToken('new')

  expect(fs.renameSync).toHaveBeenCalledTimes(1)
  expect(read()).toEqual({
    bridge: { name: 'Homebridge' },
    platforms: [
      {
        platform: 'Resideo',
        credentials: { consumerKey: 'key', refreshToken: 'new' },
      },
    ],
  })
  expect(readdirSync(folder)).toEqual(['config.json'])
})

describe('replacing a file', () => {
  it.each([0o600, 0o664])('keeps its permissions', (mode) => {
    chmodSync(config, mode)

    replaceFile(config, '{}')

    expect(read()).toEqual({})
    expect(statSync(config).mode & 0o7777).toBe(mode)
  })

  it('keeps a link, and writes the file it goes to', () => {
    const link = join(folder, 'link.json')
    symlinkSync(config, link)

    replaceFile(link, '{}')

    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(read()).toEqual({})
  })

  it('writes the file itself when it cannot be replaced', () => {
    vi.mocked(fs.renameSync).mockImplementationOnce(() => {
      throw new Error('EBUSY: resource busy or locked')
    })

    replaceFile(config, '{}')

    expect(read()).toEqual({})
    expect(readdirSync(folder)).toEqual(['config.json'])
  })
})
