# TREDO secure AI gateway

This Worker keeps Anthropic and OpenAI API keys on Cloudflare. The GitHub Pages app sends requests to this gateway; it does not contain provider keys.

## Deployment status

- Worker deployed: `tredo-ai-gateway`
- Worker URL: `https://tredo-ai-gateway.aalalsawd.workers.dev`
- Cloudflare Access hostname application created for this Worker with an allow policy for the owner's email and a 30-day session (`720h`).
- `ALLOWED_EMAIL` is stored as a Worker Secret. Provider API keys are not yet configured; add them as described below before using Claude or image generation.

## Before deployment / maintenance

1. Confirm the GitHub Pages origin in `ALLOWED_ORIGIN`. It is currently set to `https://aalalsawd-oss.github.io`; change it if the published site uses another origin.
2. Keep the allowed email private: set it as a Worker Secret using `npx wrangler secret put ALLOWED_EMAIL` and enter the one email address you will use for TREDO.
3. Install Wrangler and deploy from the repository root:
   ```sh
   npx wrangler login
   npx wrangler deploy
   ```
4. In Cloudflare Workers & Pages, open `tredo-ai-gateway` > Settings > Variables and Secrets. Add these as **Secrets**, not plain variables:
   - `ALLOWED_EMAIL` (the same email permitted by your Access policy)
   - `ANTHROPIC_API_KEY`
   - `OPENAI_API_KEY` (optional; only needed for image generation)
5. The hostname-based Cloudflare Access application is already configured for `tredo-ai-gateway.aalalsawd.workers.dev`, with an Allow policy for the owner's exact email and a 30-day session. If you recreate it, use that hostname as the application domain and a matching public destination.
6. The TREDO app's gateway URL is prefilled on the feature branch as `https://tredo-ai-gateway.aalalsawd.workers.dev`.

## Protection notes

- The Worker requires Cloudflare Access identity on every API request and independently checks the exact allowed email.
- The Durable Object applies a per-email limit of 20 requests/minute and 500 requests/day.
- CORS only permits the configured GitHub Pages origin.
- The API keys are read only from Cloudflare Worker Secrets.
- The GitHub Pages front-end remains publicly viewable. This protects AI API use, not the static page itself.
- Local browser data (leads, queue, metrics, brand notes, uploaded media) is not migrated or erased by this gateway work.

## Local development

`npx wrangler dev` supports local development, but production Access identity and provider secrets must be configured before real API tests.
