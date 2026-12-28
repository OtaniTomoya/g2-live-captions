# Private browser relay (§155)

Server only. No deployment or public build connection. Use a dedicated HTTPS host and a separate Worker, Durable Object binding and rate-limit namespace. Configure SERVICE_ORIGIN and APP_ORIGIN as distinct canonical HTTPS origins without trailing slash, EXTENSION_ORIGIN as the exact chrome-extension origin with its 32-letter ID. Set BROWSER_KEY as a Worker secret generated privately from 32 random bytes (unpadded base64url prefixed with g2br_). Never put it in source, a build variable, the URL or diagnostics. Keep request and payload logging off. Do not reuse a provider or slide key.

The browser opens WSS /browser first with a start message. The phone joins with the single-use code and its fresh public key. Only the endpoints validate the actual curve points and compare the session fingerprint. The relay checks wire shape and explicit approvals, cannot prove the users compared fingerprints or the payload is an image, and sees timing and frame sizes. Origin checks alone do not authenticate clients. Close on mismatch. Send a ping every 15 seconds while connected. Receipt acknowledges local transfer only. No reconnect or persistent sessions.

Run the browser-worker Vitest project locally with synthetic data. Do not pair real devices until client acceptance.

## Private Chrome or Edge build (§157)

Use Chromium 123 or newer. In a private checkout set BROWSER_WORKERS in src/providers.ts to a set containing one dedicated canonical HTTPS origin. Run `npm run build:browser` from the repository root and load browser-extension/dist unpacked. Pin that installation's exact EXTENSION_ORIGIN above. Only the private phone build should declare the matching WSS origin in app.json. Without a valid dedicated origin the extension contains a disabled popup with no permissions. In private phone Ask, join by code, verify the comparison and accept one screenshot per connection. Pair again for another image. Forwarding to the configured AI is a separate action.

Use the toolbar icon on a normal HTTPS tab. Compare all 32 digits on both devices before approving. Inspect the image for sensitive information before sending. Switching tabs or losing window focus cancels the preview. Closing or hiding the panel ends the session. Never assume a missing receipt means the phone did not receive the image.

## Optional email pairing (§159)

For code-only installations remove the sample send_email binding and leave BROWSER_EMAIL false. For a private mail installation configure Cloudflare Email Service with one verified recipient in destination_address and one permitted sender in allowed_sender_addresses. Replace both synthetic addresses privately. Set Worker secrets MAIL_TO and MAIL_FROM to those exact addresses. Do not commit private configuration. Use a dedicated cookie-free origin with no analytics or link rewriting. Keep the same exact APP_ORIGIN and EXTENSION_ORIGIN for both modes.

Set BROWSER_EMAIL true in the private src/providers.ts alongside BROWSER_WORKERS and rebuild both phone and extension with the same relay. Run npm run build:browser and reload browser-extension/dist. A phone join never sends mail on its own. Keep both clients visible and confirm the one-use link in a separate PC window. Compare all 32 digits independently. SQLite holds only the last day's dispatch timestamps (up to ten, pruned on the next attempt), including failures. The sender and recipient mail systems can see the link. It expires in five minutes or when either endpoint leaves.

## Tab audio protocol (§160)

Audio requires a new connection with media set to audio by both peers, including for email pairing. Never reuse a screenshot session. The relay only checks the size, order and receipt window of encrypted frames. It cannot inspect audio content. Keep the relay private. See §162 for the optional extension capture build.

## Audio endpoints (§161)

Each endpoint opts into audio before pairing, by code or email. The browser keeps at most one unsealed waiting frame. Under load, the phone receives the number of skipped samples with the next frame. Acknowledgment confirms only the local handoff. A failed handoff or timeout ends both connections with no retry. No speech recognition runs in the extension.

## Private tab capture (§162)

Keep BROWSER_AUDIO false for screenshot-only installations. In the private checkout with one valid BROWSER_WORKERS origin, opt in with BROWSER_AUDIO true and rebuild the extension. This adds tabCapture and a local AudioWorklet to the extension only. Check the permission change before reloading. No broad site or microphone permission is needed. Pairing requires a matching audio receiver. Rebuild the private phone app with the same relay and BROWSER_AUDIO enabled. In a live conversation using cloud recognition open PCのタブ音声. Enter the six-character code or choose the optional email flow on both devices. Confirm the displayed destinations, storage policy and separate translation choice before approving. The extra speech stream can incur charges. No relay is configured in the public build.

Choose audio before pairing. Compare all digits, confirm participant consent and explicitly start capture in the intended HTTPS tab. Keep the tab focused and side panel open. Use headphones. Changing tabs, navigating, hiding the panel or losing focus during capture ends the connection. The relay receives encrypted frames. Transcription is a separate phone operation.
