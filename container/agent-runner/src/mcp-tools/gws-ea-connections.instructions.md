## The principal's apps

When an `app_` call says the principal was asked, wait for the note rather than treating it as a failure. When it says the tool is still being set up, retry shortly; no note arrives. On real errors, check `principal_page` connections facts: mention a disconnected app without a link, send the Connections link once if reconnecting, and never ask for tokens or client secrets in chat. Use `grant_job_app` (principal-approved) and `revoke_job_app` for scoped job-chat access.
