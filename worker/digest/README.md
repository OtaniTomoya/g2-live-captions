# Personal morning digest (§297)

Undeployed, for a single owner. Configure a private, untracked Wrangler file with one verified owner destination and one permitted verified sender. Restrict the Email Service binding to those addresses. Never use a group, alias with forwarding or shared mailbox. Keep the SQLite namespace intact across upgrades and key rotation. Recreating it loses the duplicate barrier.

Use a dedicated HTTPS route and independent rate limit namespace. Disable previews, logs, tracing, caching and analytics. Set MAIL_FROM and MAIL_TO secrets to the exact binding addresses, ZONE to the owner's time zone (e.g. Asia/Tokyo), APP_ORIGIN and SERVICE_ORIGIN to distinct exact HTTPS origins without paths. MAIL_KEY is g2dg_ followed by 32 independently random bytes in unpadded base64url. Never put secrets in source, command arguments or URLs.

POST /digest using the app origin, Bearer authorization, no cookies and URL-encoded fields. Send action=inspect to obtain pin and zone. Reconfirm after configuration changes. For action=deliver include pin, day (YYYY-MM-DD), issued (Unix ms), partial (yes/no) and items (JSON array of up to five short titles). Send once between 06:00 and noon in the configured zone. Never retry an uncertain result. A claim can suppress delivery even on failure. Acceptance is not proof of receipt. Mail may contain personal information and cannot be recalled. Disable the binding to stop future handoffs.

Run the digest-worker Vitest project locally with synthetic inputs only.
