## v3.3.3 (Pending Release)

### Changed

- chore(deps): update the antfu eslint config to v11
- fix(ui): show the same logo on the settings page as in the readme
- chore(github): let Dependabot check for updates once a month, with small updates together
- fix: say so in homekit when a thermostat could not be changed, and keep showing its real state
- fix: always send off to a thermostat in homekit, also when it was off at the last status
- fix: say so in homekit when the fan of a thermostat could not be changed
- fix: refuse a mode change for a thermostat model which does not take one, instead of showing it
- fix: show a thermostat in emergency heat or an unknown mode as heating, and not as off
- fix: give a new thermostat in celsius the right temperature limits in homekit from the start
- fix: show a water leak in homekit right after a restart, and never no leak when it is not known
- fix: show the real state of thermostats and room sensors in homekit right after a restart
- fix: only show a shutoff valve as closed when resideo says so, and ask at once when it does not
- fix(ui): keep the consumer key and secret out of the address of the login window
- fix: show no response for a thermostat mode which homekit cannot show, and not the last mode
- fix: do not turn a thermostat back on when only its temperature changes
- fix: never keep no leak when resideo does not say if there is a leak, also in matter
- fix: show no response for a sensor without readings, and not a made-up 20 degrees and 50% humidity
- fix: also use the temperature unit override for the temperatures which are sent to resideo
- feat(ui): use the shared settings page of the homebridge plugins
- chore: remove ts-node, nodemon and typedoc, which nothing uses
- ci: use the same release workflow as the other plugins
- fix(ui): give the settings page the same look as in the other plugins
- chore(github): use the default code scanning of github, without a workflow file
- chore(lint): turn off three old rules for vue files
- chore(deps): dependency updates

## v3.3.2 (2026-12-29)

### Changed

- fix: report it when a shutoff valve could not be opened or closed in homekit
- fix: show no response in homekit after three failed status requests in a row
- fix(matter): show a device as not reachable after three failed status requests in a row
- fix(matter): show a restored device as not reachable until resideo has answered
- chore(deps): dependency updates

## v3.3.1 (2026-12-28)

### Changed

- fix: keep the new refresh token out of the debug log
- fix: keep the api key out of the log when resideo sends an unreadable answer
- fix: stop at the max retries during an outage, and stop all retries on shutdown
- fix: keep homebridge running when a fan or room priority change fails again
- fix: keep homebridge running when resideo sends a status with missing values
- fix: stop waiting for an answer from resideo after 30 seconds
- fix: look for the devices again when resideo cannot be reached at start
- fix: show no response for a restored accessory until its device is found
- fix(schema): show the matter settings and their warning in the settings form
- fix(ui): only let the settings page use the login server, and check the host it gets
- test: give a matter test more time, as it could fail on a busy computer
- fix: write the new refresh token safely, so a power cut cannot damage config.json
- docs: use the new certified by homebridge badge in the readme

## v3.3.0 (2026-12-27)

### Changed

- fix(matter): always use homekit, since matter mode removed accessories and added none
- fix: start the plugin when a device in the config has no device class
- feat(matter): show thermostats, leak detectors, valves and room sensors with matter
- fix: only show room thermostats in homekit when rooms are displayed as a thermostat
- fix: hide room sensors in homekit when they are hidden in the settings
- fix: pick the right room when a room thermostat in homekit sets the room priority
- fix: use the config entry of a room sensor, so it can be hidden from the devices tab
- fix: give room thermostats of two thermostats their own id in homekit
- fix: keep the room temperature and humidity of room thermostats in homekit up to date
- chore(deps): dependency updates

## v3.2.7 (2026-12-13)

### Changed

- fix(build): list the node.js types in tsconfig, a dependency stopped loading them
- fix: keep thermostat settings like the fan mode mapping after each status refresh (#949)
- chore(deps): dependency updates

## v3.2.6 (2026-11-19)

### Changed

- fix: show the open leak alarm and the humidity of l1 leak detectors (#946)
- chore(deps): dependency updates

## v3.2.5 (2026-11-14)

### Changed

- ci: update github actions to their latest versions (#942)
- fix(schema): give the default logging and unit choices a value, so the ui stops flagging them
- docs: remove dead product links and mention matter support in the readme
- chore: leave CLAUDE.md out of the published package
- fix: read leak detectors from the location list when their own status is missing (#946)
- ci: publish releases with node.js v26, the current lts
- chore(deps): dependency updates

## v3.2.4 (2026-10-18)

### Changed

- fix(schema): require the temperature unit override to drop the duplicate unset entry
- chore(deps): dependency updates

## v3.2.3 (2026-08-16)

### Changed

- fix(matter): pass the accessory list alone when updating a cached matter accessory
- chore(deps): dependency updates

## v3.2.2 (2026-08-13)

### Changed

- fix: keep debug warnings, errors and successes out of the log unless debug is on
- chore(deps): dependency updates

## v3.2.1 (2026-08-09)

### Changed

- chore: keep test files out of the published package
- chore(github): run the build and tests in ci, on node 22, 24 and 26
- chore: use the same lint setup across every plugin
- chore: add a changelog:sync script to populate the pending section from the commits
- chore: count a repeated commit subject once when syncing the changelog
- chore(github): check the changelog against the commits in ci
- chore(deps): dependency updates
- chore: restore the original author and remove personal funding links
- docs: add node 26 to the supported node versions
- chore: allow dependency install scripts by package name rather than pinned version, so a version bump cannot silently block a native build
- chore: exclude test files and the test config from the published package
- fix: restore debug logging when the plugin runs in a child bridge
- fix: make room priority work on room sensor thermostats
- fix: keep showing device messages when the logging level is set to standard
- fix: send the room sensor's humidity to homekit, so the tile updates
- fix: actually remove a service when its hide setting is turned on
- fix: show the real firmware version on a t9 or t10, not the plugin's own version
- fix: make the retry, stateful switch and valve type settings do what they say
- fix: recover from a connection dropped mid-response instead of crashing the bridge
- fix: stop the token refresh and device polling when homebridge shuts down
- fix: stop writing the access token into the debug log
- fix: log the error message rather than the whole error object, which can carry the api response
- fix: stop confirming updateRate in the log, when nothing reads it
- fix: clamp the poll and retry delays, so a very large setting cannot make them fire every millisecond

## v3.2.0 (2026-07-27)

### Changed

- chore(github): use the shared homebridge action to deprecate past pre-releases
- feat(ui): add, remove and hide devices from the config via the devices tab
- style(ui): standardise the custom ui layout and sync the support tab with the readme
- feat(ui): add a remove all devices action to the my devices tab
- fix(schema): declare required fields the standard way so the homebridge ui stops reporting a config validation failure
- chore: declare the supports-hap transport keyword for the homebridge ui
- chore(deps): dependency updates
- docs(changelog): list every unreleased commit in the pending section

## v3.1.5 (2026-07-24)

### Changed

- fix(ui): spell out that the sign-in window wants the resideo app account, not the developer account (#930) (@dash16)

## v3.1.4 (2026-07-20)

### Changed

- fix(ui): use the working resideo api host for login, so the setup flow stops failing on an expired certificate (#927) (@cowboydaks) (@carlosfranceschi)
- fix(ui): exchange the login code with fetch instead of shelling out to curl

## v3.1.3 (2026-07-20)

### Changed

- fix(schema): give the logging levels clear, distinct names
- chore(deps): dependency updates

## v3.1.2 (2026-07-18)

### Changed

- chore(github): update the setup-node action to v7
- fix: report the water shutoff valve state from the valve rather than its online status (#785) (@bsteinbach112)
- chore(deps): dependency updates

## v3.1.1 (2026-07-15)

### Changed

- fix: use the updated honeywell api endpoints (#924) (@wesleydeland)
- chore(deps): update dependencies
- chore: add .idea to .gitignore
- chore(github): align workflows, funding and issue templates with the other org plugins
- chore: align npm publishing files with the other org plugins
- chore: standardise the eslint setup with the other org plugins
- refactor: store device instances on their accessories like the other org plugins
- style: apply the standardised lint rules
- chore: standardise the package scripts and publishing config
- chore: update the plugin metadata for the new maintainer
- chore: sync the package version with the released v3.1.0
- docs: refresh the readme
- docs: add claude and copilot instructions files
- docs: use the standard org readme banner
- fix: keep matter display names within the 32 character limit

## [3.1.0](https://github.com/homebridge-plugins/homebridge-resideo/compare/v3.0.2...v3.1.0) (2026-05-04)

### Enhancements
- Added fan mode mapping configuration for simplified HomeKit fan control and Siri-friendly fan behavior in thermostats ([#880](https://github.com/homebridge-plugins/homebridge-resideo/pull/880)).
- Added a `convertUnits` configuration option to override temperature unit conversion when the Resideo API reports mismatched units ([#881](https://github.com/homebridge-plugins/homebridge-resideo/pull/881)).
- Enabled switching the thermostat fan between `Auto` and `On` while HomeKit fan target state remains `AUTO` ([#886](https://github.com/homebridge-plugins/homebridge-resideo/pull/886)).

### Bug Fixes
- Fixed current temperature conversion so Fahrenheit readings from the Resideo API are converted correctly when HomeKit is using Celsius ([#882](https://github.com/homebridge-plugins/homebridge-resideo/pull/882)).

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v3.0.2...v3.1.0

## [3.0.2](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v3.0.2) (2025-03-04)

# *No New Releases During Lent*

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v3.0.1...v3.0.2

## [3.0.1](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v3.0.1) (2025-01-25)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v3.0.0...v3.0.1

## [3.0.0](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v3.0.0) (2025-01-16)

### What's Changes
- This plugins has moved to a scoped plugin under the `@homebridge-plugins` org.
  - Homebridge UI is designed to transition you to the new scoped plugin.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.9...v3.0.0

## [2.1.9](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.9) (2024-12-19)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.8...v2.1.9

## [2.1.8](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.8) (2024-11-04)

### What's Changes
- Fix refreshRate Issue

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.7...v2.1.8

## [2.1.7](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.7) (2024-11-03)

### What's Changes
- Revert to using `axios` instead of `undici`
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.6...v2.1.7

## [2.1.6](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.6) (2024-10-24)

### What's Changes
- Fix for UI linking issues and refresh issues.
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.5...v2.1.6

## [2.1.5](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.5) (2024-09-25)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.4...v2.1.5

## [2.1.4](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.4) (2024-07-16)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.3...v2.1.4

## [2.1.3](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.3) (2024-07-06)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.2...v2.1.3

## [2.1.2](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.2) (2024-05-30)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.1...v2.1.2

## [2.1.1](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.1) (2024-05-29)

### What's Changes
- Fix for UI linking issues and refresh issues.
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.1.0...v2.1.1

## [2.1.0](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.1.0) (2024-05-26)

### What's Changes
- Major refactoring of resideo `device` files.
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.0.1...v2.1.0

## [2.0.1](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.0.1) (2024-04-27)

### What's Changes
- Attempt to fix UI [#822](https://github.com/homebridge-plugins/homebridge-resideo/pull/822), Thanks [@bwp91](https://github.com/bwp91)

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v2.0.0...v2.0.1

## [2.0.0](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v2.0.0) (2024-01-31)

### What's Changes
- Moved from CommonJS to ES Module
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.4.6...v2.0.0

## [1.4.6](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.4.6) (2024-01-16)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.4.5...v1.4.6

## [1.4.5](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.4.5) (2023-12-15)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.4.4...v1.4.5

## [1.4.4](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.4.4) (2023-11-26)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.4.3...v1.4.4

## [1.4.3](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.4.3) (2023-10-31)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.4.2...v1.4.3

## [1.4.2](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.4.2) (2023-08-27)

### What's Changes
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.4.1...v1.4.2

## [1.4.1](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.4.1) (2023-08-19)

### What's Changes
- Fixed LeakSensor Inital status not pulling on restart.
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.4.0...v1.4.1

## [1.4.0](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.4.0) (2023-08-19)

### What's Changes
- Added Support for reading status of L5 Water Shutoff.
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.3.0...v1.4.0

## [1.3.0](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.3.0) (2023-04-08)

### What's Changes
- Added Config that allows `Auto` mode to be enabled for Thermostats even if API doesn't have `Auto` enabled.
- Housekeeping and updated dependencies.
  - This release will end support for Node v14.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.2.0...v1.3.0

## [1.2.0](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.2.0) (2022-12-08)

### What's Changes
- Added Config that allows device(s) to be published as an external accessory.
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.1.0...v1.2.0

## [1.1.0](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.1.0) (2022-10-18)

### What's Changes
- Added Config to allow manually setting firmware version.
- Housekeeping and updated dependencies.

**Full Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/compare/v1.0.0...v1.1.0

## [1.0.0](https://github.com/homebridge-plugins/homebridge-resideo/releases/tag/v1.0.0) (2022-09-23)

### What's Changes
- Move from `homebridge-honeywell-home` to `homebridge-resideo`

**homebridge-honeywell-home Changelog**: https://github.com/homebridge-plugins/homebridge-resideo/blob/latest/honeywell/homebridge-honeywell-home-changelog.md
