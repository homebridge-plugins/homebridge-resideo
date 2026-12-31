<script setup lang="ts">
/** How to get a key and secret from Resideo. The plugin cannot do this for the user. */
import { copyText, getHost } from '@bwp91/plugin-ui-kit'

const callbackUrl = `http://${window.location.hostname}:8585/auth`

async function copy(): Promise<void> {
  if (await copyText(callbackUrl)) {
    getHost().toast.success('Callback URL copied to clipboard.', 'Copied')
  } else {
    getHost().toast.error('Unable to copy automatically - please select the URL and copy it manually.', 'Error')
  }
}
</script>

<template>
  <ol class="uk-steps">
    <li>
      Log in or create a <strong>developer</strong> account at
      <a href="https://developer.honeywellhome.com/user" target="_blank" rel="noreferrer noopener">developer.honeywellhome.com/user</a>.
      <p class="uk-hint">
        This is a separate account from the one you use in the Honeywell Home / Resideo app. It is only used to make the key and secret below.
      </p>
    </li>
    <li>
      Click <strong>Create New App</strong>.
    </li>
    <li>
      Give your application a name, and enter this <strong>Callback URL</strong> exactly as it is here:
      <div class="input-group mt-2">
        <input type="text" class="form-control" readonly :value="callbackUrl" aria-label="Callback URL">
        <button class="btn btn-primary" type="button" @click="copy">
          Copy
        </button>
      </div>
    </li>
    <li>
      Enter the new <strong>Consumer Key</strong> and <strong>Consumer Secret</strong> in the Account tab.
    </li>
  </ol>
</template>
