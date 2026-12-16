# Older changes
## 0.3.0 (2026-12-11)
* (Thorsten Böttler) Receive WhatsApp messages: new tab "Receive" with chat with yourself, allowlist and group option; last message in `received.*`, connection in `info.eventsConnected`; session status is updated live
* (Thorsten Böttler) Admin 7.6.20 or newer is required, the configuration dialog adapts to all screen sizes
* (Thorsten Böttler) Removed the npm installation instructions from the README, please install via the Admin UI
* (Thorsten Böttler) Tests also run with Node.js 26, release job uses Node.js 24
* (Thorsten Böttler) Dependabot with 7-day cooldown and the standard ioBroker auto-merge workflow, `@iobroker/types` and `@types/node` 22 as dev dependencies

## 0.2.0 (2026-12-11)
* (Thorsten Böttler) Connection check also checks the WhatsApp session: `info.connection` is only `true` when the session is `ready`, new state `info.sessionStatus`
* (Thorsten Böttler) Session ID can also be the session name, it is resolved automatically
* (Thorsten Böttler) Phone numbers with `+`, `00`, spaces or `-` are accepted, IDs with `@` (e.g. `@lid`) are no longer changed
* (Thorsten Böttler) Recipient numbers are no longer written to the info log
* (Thorsten Böttler) Fixed adapter title translations and shrunk the adapter icon to 512×512
* (Thorsten Böttler) Updated dependencies
* (Thorsten Böttler) Fixed Dependabot configuration and auto-merge workflow, type checking passes again

## 0.1.0 (2026-12-11)
* (Thorsten Böttler) Fixed: group chats selected in the Blockly block were sent as private chats
* (Thorsten Böttler) Breaking: the `sendTo` callback now always receives an object, `JSON.parse(result)` is no longer needed
* (Thorsten Böttler) Connection to Open-WA is re-checked every 60 seconds
* (Thorsten Böttler) API token is shown as a password field and protected from other adapters
* (Thorsten Böttler) Optional `filename` for media messages, default file name matches the MIME type
* (Thorsten Böttler) Request timeout, trailing slash in server URL, check for missing session ID, message text only in debug log
* (Thorsten Böttler) Unit tests for the send logic

## 0.0.4 (2026-12-10)
* (ulises2k) Fixed video, audio and document messages being sent to the image endpoint (#10)
* (Thorsten Böttler) Updated `@iobroker/testing` to 6.x for js-controller 8 compatibility

## 0.0.3 (2026-05-24)
* Adding missing translations

## 0.0.2 (2026-05-23)
* README.md correction

## 0.0.1 (2026-05-22)
* (Thorsten Böttler) Initial release
* Send text, image, video, audio and document messages
* Blockly integration with full featured block
* Encrypted storage of the API token
* Connection status indicator via `info.connection`
