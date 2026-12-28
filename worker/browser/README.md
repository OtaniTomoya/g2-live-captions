# Private browser relay (§155)

Server only. No deployment or public build connection. Use a dedicated HTTPS host and a separate Worker, Durable Object binding and rate-limit namespace. Configure SERVICE_ORIGIN and APP_ORIGIN as distinct canonical HTTPS origins without trailing slash, EXTENSION_ORIGIN as the exact chrome-extension origin with its 32-letter ID. Set BROWSER_KEY as a Worker secret generated privately from 32 random bytes (unpadded base64url prefixed with g2br_). Never put it in source, a build variable, the URL or diagnostics. Keep request and payload logging off. Do not reuse a provider or slide key.

The browser opens WSS /browser first with a start message. The phone joins with the single-use code and its fresh public key. Only the endpoints validate the actual curve points and compare the session fingerprint. The relay checks wire shape and explicit approvals, cannot prove the users compared fingerprints or the payload is an image, and sees timing and frame sizes. Origin checks alone do not authenticate clients. Close on mismatch. Send a ping every 15 seconds while connected. Receipt acknowledges local transfer only. No reconnect or persistence.

Run the browser-worker Vitest project locally with synthetic data. Do not pair real devices until client acceptance.

## Private Chrome or Edge build (§157)

Use Chromium 123 or newer. In a private checkout set BROWSER_WORKERS in src/providers.ts to a set containing one dedicated canonical HTTPS origin. Run `npm run build:browser` from the repository root and load browser-extension/dist unpacked. Pin that installation's exact EXTENSION_ORIGIN above. Only the private phone build should declare the matching WSS origin in app.json. Without a valid dedicated origin the extension contains a disabled popup with no permissions. In private phone Ask, join by code, verify the comparison and accept one screenshot per connection. Pair again for another image. Forwarding to the configured AI is a separate action.

Use the toolbar icon on a normal HTTPS tab. Compare all 32 digits on both devices before approving. Inspect the image for sensitive information before sending. Switching tabs or losing window focus cancels the preview. Closing or hiding the panel ends the session. Never assume a missing receipt means the phone did not receive the image.
