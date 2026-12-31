import type { Sample } from '@bwp91/plugin-ui-kit/testing'

/** Made-up data for the tests and for `npm run ui:preview`. */
export default {
  config: {
    name: 'Resideo',
    credentials: {
      accessToken: 'access',
      consumerKey: 'my-key',
      consumerSecret: 'my-secret',
      refreshToken: 'refresh',
    },
    options: {
      refreshRate: 120,
      devices: [
        {
          deviceID: 'LCC-9',
          configDeviceName: 'Attic',
          deviceClass: 'Thermostat',
          external: true,
        },
      ],
    },
  },
  accessories: [
    {
      UUID: 'uuid-1',
      displayName: 'Hallway',
      context: {
        device: { deviceClass: 'Thermostat', deviceID: 'LCC-1' },
        deviceID: 'LCC-1',
        firmwareRevision: '02.10.22',
        model: 'T9-T10',
      },
    },
    {
      UUID: 'uuid-2',
      displayName: 'Bedroom Sensor',
      context: { deviceID: 'serial-1', model: 'IndoorAirSensor' },
    },
  ],
  requests: {
    'Set Resideo Login': () => ({ status: 'ok' }),
    'Start Resideo Login Server': () => ({ status: 'ok', token: 'login-token' }),
  },
} satisfies Sample
