# dFans Official Support Demo

Lightweight 24/7 online customer support page backed directly by the knowledge base in `kb/system_prompt_en.md`.

## Repository Structure

- `kb/system_prompt_en.md` — English customer support knowledge base & system prompt (maintained by Iris). Every push to `main` automatically updates the live assistant.
- `public/index.html` — Clean English web chat interface for external creators and fans.
- `api/chat.js` — Vercel Serverless Function (`POST /api/chat`).
- `functions/api/chat.js` — Cloudflare Pages Function (`POST /api/chat`).

## One-Click Deployment (Vercel — Recommended)

1. Log in to [Vercel](https://vercel.com) with GitHub and click **Add New → Project**.
2. Import `ecevest-ctrl/dfans-support-demo`.
3. Under **Environment Variables**, add **one** of the following LLM API keys:
   - `OPENAI_API_KEY` (defaults to `gpt-4o-mini`; also supports any OpenAI-compatible provider if `LLM_BASE_URL` and `LLM_MODEL` are set)
   - `ANTHROPIC_API_KEY` (defaults to `claude-3-5-haiku-latest`)
   - `GEMINI_API_KEY` (defaults to `gemini-2.0-flash`)
   *(Optional)* Set `LLM_MODEL` to specify another model name.
4. Click **Deploy**. Share the generated `https://...vercel.app` link with external users for testing.

## Alternative Deployment (Cloudflare Pages)

1. In Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git**, select `ecevest-ctrl/dfans-support-demo`.
2. Set **Build output directory** to `public` (leave Build command empty).
3. Add `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` under **Environment variables** (and compatibility flag `nodejs_compat` if reading local fs, otherwise it automatically falls back to reading `kb/system_prompt_en.md` from GitHub `main`).

## Updating Knowledge Base

Edit and push `kb/system_prompt_en.md` to `main`. Vercel / Cloudflare Pages will redeploy automatically within ~15–30 seconds.
