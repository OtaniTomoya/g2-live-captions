# Google Drive authorization

This Worker is optional. It handles sign-in, renewal and revocation only. In a dedicated phone build, register the Worker origin in both DRIVE_WORKERS and the app network whitelist. The phone sends the confirmed summary directly to Google Docs. Do not deploy the calendar Worker in its place.

1. Create a separate Google Cloud project with the Docs and Drive APIs enabled. Use a dedicated web OAuth client and only the [drive.file scope](https://developers.google.com/workspace/docs/api/auth). Register the exact HTTPS Worker origin followed by `/callback`. Never reuse the Calendar project or client.
2. Use the Wrangler configuration in this directory with its own HTTPS hostname, DrivePair namespace and rate limit. Set SERVICE_ORIGIN to that origin and APP_ORIGIN to the exact HTTPS app origin. Use no trailing slash. Keep preview endpoints, request logging and tracing off, including at any upstream proxy.
3. Set DRIVE_CLIENT_ID, DRIVE_CLIENT_SECRET and DRIVE_ENVELOPE_KEY through the Worker secret store. Use a fresh independent 32-byte random key in standard base64. Never commit values. Losing this key requires reauthorization.
4. Test with synthetic content and a dedicated test account. Check the scope on both exchange and refresh, single-use confirmation and independent revocation. If the scope is absent or unexpected, the Worker returns no tokens. Remove an unexpected grant from the Google account permissions page.
