# dFans AI support preview

Web chat uses the three Markdown files and FAQ in kb/shared plus kb/web/instructions.md. Keep the email channel's existing configuration and kb root files separate. See AGENTS.md for the preview, release and rollback workflow.

Set WEB_OPENROUTER_API_KEY in the deployment environment for a dedicated preview key. Otherwise OPENROUTER_API_KEY is used if available. Web preview uses google/gemini-4-carbon with low reasoning and 4096 output tokens. Without either key it keeps the existing provider settings and displays “Alternate preview model”. No production credentials belong in this public repository.

Deploy with Vercel using vercel.json. The footer shows the preview build and the requested knowledge commit. A release-only commit changes the build ID even if shared content is identical. Neither value proves the server has applied the release. Keep deploy/production.json commitId null until the first intentional release.

Run node --test test/demo-kb.test.js locally with Node 18+. Tests use mocked model responses.
