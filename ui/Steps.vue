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
  <ol>
    <li class="mb-3">
      Login / create a <strong>developer</strong> account at <a href="https://developer.honeywellhome.com/user" target="_blank" rel="noreferrer noopener">https://developer.honeywellhome.com/user</a>.
      <br>
      <small class="text-muted">This is a separate account from the one you use in the Honeywell Home / Resideo app. It is only used to generate the key and secret below.</small>
    </li>
    <li class="mb-3">
      Click <strong>Create New App</strong>.
    </li>
    <li class="mb-3">
      Give your application a name, and enter the 'Callback URL' exactly as it is displayed below.
      <div class="input-group mt-3">
        <input type="text" class="form-control" readonly :value="callbackUrl" aria-label="Callback URL">
        <button class="btn btn-primary m-0" type="button" @click="copy">
          Copy
        </button>
      </div>
    </li>
    <li>Enter the generated 'Consumer Key' and 'Consumer Secret' on the Account page.</li>
  </ol>
</template>
