# OneDrive authorization

Use a dedicated Microsoft Entra app registration for work, school and personal Microsoft accounts. Configure a Web redirect URI matching the HTTPS SERVICE_ORIGIN plus `/callback`. Allow only delegated Microsoft Graph `Files.ReadWrite.AppFolder` and `offline_access`. Remove default User.Read. Never reuse the Google clients or grant application permissions.

Use the Wrangler configuration in this folder with its own OneDrivePair namespace, rate limit and hostname. Set SERVICE_ORIGIN and APP_ORIGIN to distinct exact HTTPS origins without trailing slashes. Configure ONEDRIVE_CLIENT_ID, ONEDRIVE_CLIENT_SECRET and ONEDRIVE_ENVELOPE_KEY through the Worker secret store. Use a fresh independent 32-byte random key in standard base64. Keep preview URLs, request logs and traces disabled including on upstream proxies. Never commit secret values.

Use a dedicated test account. Confirm the requested scope, the short confirmation deadline after redirect, single-use exchange and refresh rotation. Remove consent in the Microsoft account after testing. This service does not revoke Microsoft sessions or access files. For phone pairing, register exactly one HTTPS Worker origin in ONEDRIVE_WORKERS in src/providers.ts and in the app.json network allowlist. Rebuild the app and open 設定 → OneDrive. File upload remains pending.
