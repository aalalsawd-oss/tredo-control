# TREDO secure AI gateway

This Worker keeps Anthropic and OpenAI API keys on Cloudflare. The GitHub Pages app sends requests to this gateway; it does not contain provider keys.

## Before deployment

1. Confirm the GitHub Pages origin in `ALLOWED_ORIGIN`. It is currently set to `https://aalalsawd-oss.github.io`; change it if the published site uses another origin.
2. Keep the allowed email private: set it as a Worker Secret using `npx wrangler secret put ALLOWED_EMAIL` and enter the one email address you will use for TREDO.
3. Install Wrangler and deploy from the repository root:
   ```sh
   npm install -D wrangler
   npx wrangler login
   npx wrangler deploy
   ```
4. In Cloudflare Workers & Pages, open `tredo-ai-gateway` > Settings > Variables and Secrets. Add these as **Secrets**, not plain variables:
   - `ALLOWED_EMAIL` (the same email permitted by your Access policy)\n   - `ANTHROPIC_API_KEY`
   - `OPENAI_API_KEY` (optional; only needed for image generation)
5. In Workers & Pages, open the Worker > Access and choose **Protect this Worker behind Access**. Protect production traffic and set the Allow policy to your exact email. Use a 30-day session if offered.
6. Copy the production `workers.dev` URL and put it into the TREDO app's Gateway URL setting.

## Protection notes

- The Worker requires Cloudflare Access identity on every API request and independently checks the exact allowed email.
- The Durable Object applies a per-email limit of 20 requests/minute and 500 requests/day.
- CORS only permits the configured GitHub Pages origin.
- The API keys are read only from Cloudflare Worker Secrets.
- The GitHub Pages front-end remains publicly viewable. This protects AI API use, not the static page itself.
- Local browser data (leads, queue, metrics, brand notes, uploaded media) is not migrated or erased by this gateway work.

## Local development

`npx wrangler dev` supports local development, but production Access identity and provider secrets must be configured before real API tests.
