# TREDO social conversation ingestion

## Scope
This branch adds the database foundation for importing conversations that the connected platform APIs explicitly make available. It is an inbound/read-only data pipeline.

## Hard boundaries
- No outbound message, reply, comment, follow, or customer-contact operation exists in this integration.
- Do not request information from customers.
- Do not collect phone numbers unless they are already lawfully present in an authorized conversation payload and there is a documented need.
- Keep provider tokens server-side only; never store secrets in D1 settings or browser storage.
- Deduplicate provider messages by (owner_email, platform, external_message_id).
- Preserve source platform, conversation ID, participant identifiers, timestamp, and evidence summary for traceability.
- Store only the fields needed for CRM and analytics; avoid retaining unnecessary raw provider payloads.

## Platform availability
- Telegram: a bot can receive future updates for chats/channels where it is present and has the required rights/update configuration. Bot API does not provide a general export of every historical private conversation or every channel member's private details.
- Instagram: access to inbox conversations depends on the account type, app configuration, permissions, and Meta review/advanced access. Only conversations returned by approved APIs/webhooks can be imported.
- TikTok: do not assume a general-purpose Direct Messages/inbox API is available. Import only if TikTok explicitly grants an applicable API/product and scope to this app; otherwise mark inbox import unsupported rather than scraping or automating the website.

## Current implementation status
This commit creates the storage schema only. It does not connect provider apps, create OAuth credentials, register webhooks, import messages, or deploy the Worker. Provider-specific adapters must verify webhook authenticity and OAuth state before writing to these tables.
