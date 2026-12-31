import { definePluginUi, deviceFields, deviceInfo, devicesTab, settingsTab, supportTab } from '@bwp91/plugin-ui-kit'

import logo from '../branding/Homebridge_x_Resideo.svg'
import Account from './Account.vue'
import Intro from './Intro.vue'

export default definePluginUi({
  name: 'homebridge-resideo',
  logo: { src: logo, width: '60%' },
  firstConfig: { name: 'Resideo' },
  intro: Intro,
  introOpens: 'account',
  opens: 'account',
  tabs: [
    settingsTab(),
    {
      id: 'account',
      component: Account,
      // It listens for the login, and starts the login server, which can only run once
      keep: true,
      label: 'Account',
    },
    devicesTab({
      fields: deviceFields({
        id: device => device.context.deviceID,
        model: device => device.context.model ?? deviceInfo(device, 'Model'),
        firmware: device => device.context.firmwareRevision,
      }),
      config: {
        lists: ['options.devices'],
        idKey: 'deviceID',
        idOf: device => device.context.deviceID,
        // The platform also compares the ids exactly
        exactId: true,
        newEntry: ({ context, displayName }) => ({
          deviceID: context.deviceID,
          configDeviceName: displayName,
          // The settings form only shows a device's own settings once it knows the class. Room sensors are not devices of their
          // own and have none
          ...(context.device?.deviceClass
            ? { deviceClass: context.device.deviceClass }
            : {}),
        }),
        hideKey: 'hide_device',
      },
    }),
    supportTab(),
  ],
})
