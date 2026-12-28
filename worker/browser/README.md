# Private browser relay (§155)

Server only. No deployment or public build connection. Use a dedicated HTTPS host and a separate Worker, Durable Object binding and rate-limit namespace. Configure SERVICE_ORIGIN and APP_ORIGIN as distinct canonical HTTPS origins without trailing slash, EXTENSION_ORIGIN as the exact chrome-extension origin with its 32-letter ID. Set BROWSER_KEY as a Worker secret generated privately from 32 random bytes (unpadded base64url prefixed with g2br_). Never put it in source, a build variable, the URL or diagnostics. Keep request and payload logging off. Do not reuse a provider or slide key.

The browser opens WSS /browser first with a start message. The phone joins with the single-use code and its fresh public key. Only the endpoints validate the actual curve points and compare the session fingerprint. The relay checks wire shape and explicit approvals, cannot prove the users compared fingerprints or the payload is an image, and sees timing and frame sizes. Origin checks alone do not authenticate clients. Close on mismatch. Send a ping every 15 seconds while connected. Receipt acknowledges local transfer only. No reconnect or persistence.

Run the browser-worker Vitest project locally with synthetic data. Do not pair real devices until client acceptance.
