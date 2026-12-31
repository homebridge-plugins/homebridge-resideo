<script setup lang="ts">
/** Links the Resideo account. The plugin's own server.ts runs a small login server, and says when the login worked. */
import { ButtonRow, changeConfig, FormField, getHost, NoticeBox, readConfig, request, saveConfig, showError, UiCard } from '@bwp91/plugin-ui-kit'
import { onBeforeUnmount, onMounted, ref } from 'vue'

import Steps from './Steps.vue'

const consumerKey = ref('')
const consumerSecret = ref('')
const isLinked = ref(false)
const isDone = ref(false)
const isIncomplete = ref(false)

const host = getHost()
let loginToken = ''
let loginWindow: Window | null = null

function hasBoth(): boolean {
  isIncomplete.value = !consumerKey.value || !consumerSecret.value
  return !isIncomplete.value
}

/** In the middle of the browser window */
function openWindow(url: string): Window | null {
  const width = 450
  const height = 700
  const { outerHeight, outerWidth, screenX, screenY } = window.top!
  const left = outerWidth / 2 + screenX - width / 2
  const top = outerHeight / 2 + screenY - height / 2
  return window.open(url, 'honeywell-auth', [
    'toolbar=no',
    'location=no',
    'directories=no',
    'status=no',
    'menubar=no',
    'scrollbars=no',
    'resizable=no',
    'copyhistory=no',
    `width=${width}`,
    `height=${height}`,
    `top=${top}`,
    `left=${left}`,
  ].join(', '))
}

function link(): void {
  if (!hasBoth()) {
    return
  }
  // The key and secret go to the plugin through Homebridge, and not in the address: that is not encrypted, and stays in the browser
  // history. The window opens without waiting for it, or the browser would block it.
  const attempt = String(Date.now())
  request('Set Resideo Login', { attempt, key: consumerKey.value, secret: consumerSecret.value }).catch(showError)
  const { hostname } = window.location
  loginWindow = openWindow(`http://${hostname}:8585/start?attempt=${attempt}&host=${encodeURI(hostname)}&token=${loginToken}`)
}

async function onLogin(event: Event): Promise<void> {
  try {
    const { access, key, refresh, secret } = (event as MessageEvent).data
    if (!access || !refresh) {
      throw new Error('no access/token received from server')
    }
    loginWindow?.close()
    await changeConfig((config) => {
      config.credentials = {
        consumerKey: key,
        consumerSecret: secret,
        accessToken: access,
        refreshToken: refresh,
      }
    })
    await saveConfig()
    host.toast.success('Successfully Linked Resideo Account', 'homebridge-resideo')
    isDone.value = true
  } catch (error) {
    showError(error)
  }
}

async function unlink(): Promise<void> {
  try {
    await changeConfig((config) => {
      delete config.credentials
    })
    await saveConfig()
    consumerKey.value = ''
    consumerSecret.value = ''
    isIncomplete.value = false
    isLinked.value = false
    host.toast.success('The login is removed from the config.', 'Account Unlinked')
  } catch (error) {
    showError(error)
  }
}

onMounted(async () => {
  host.addEventListener('creds-received', onLogin)
  try {
    const credentials = (await readConfig())?.credentials
    consumerKey.value = credentials?.consumerKey ?? ''
    consumerSecret.value = credentials?.consumerSecret ?? ''
    isLinked.value = !!consumerKey.value && !!consumerSecret.value
    loginToken = (await request('Start Resideo Login Server')).token
  } catch (error) {
    showError(error, 'HTTP Server Not Started')
  }
})
onBeforeUnmount(() => host.removeEventListener('creds-received', onLogin))
</script>

<template>
  <NoticeBox v-if="isDone" kind="success">
    Your account is linked and saved. Please close this window and restart Homebridge.
  </NoticeBox>
  <UiCard v-else title="Resideo Account">
    <form @submit.prevent="link">
      <NoticeBox v-if="isIncomplete" kind="warning">
        Please enter both values.
      </NoticeBox>
      <details v-if="!isLinked" class="mb-3">
        <summary>How to get a key and secret</summary>
        <Steps class="mt-3" />
      </details>
      <FormField v-slot="{ id }" label="Consumer Key" required>
        <input :id="id" v-model="consumerKey" type="text" class="form-control" autocomplete="off">
      </FormField>
      <FormField v-slot="{ id }" label="Consumer Secret" required>
        <input :id="id" v-model="consumerSecret" type="text" class="form-control" autocomplete="off">
      </FormField>
      <NoticeBox kind="info">
        <strong>Which account does the next window want?</strong>
        <br>
        Continuing opens a Honeywell/Resideo sign-in window. Sign in there with your <strong>Honeywell Home / Resideo app</strong> account &mdash; the same email and password you use in the phone app to see your thermostats. That is <em>not</em> the developer account you used above, and your browser may try to autofill the wrong one.
        <p class="uk-hint mt-2">
          If that account will not sign in even though the password is right, use <strong>Forgot password</strong> in that window and reset it &mdash; that has fixed it for others.
        </p>
      </NoticeBox>
      <ButtonRow>
        <button type="submit" class="btn btn-primary">
          {{ isLinked ? 'Relink Account' : 'Link Account' }} &rarr;
        </button>
        <button v-if="isLinked" type="button" class="btn btn-danger" @click="unlink">
          Unlink Account
        </button>
      </ButtonRow>
    </form>
  </UiCard>
</template>
