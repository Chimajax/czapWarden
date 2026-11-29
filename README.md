# czapWarden

> A Solidity pull-request reviewer you can walk away from.

**Track:** Developer Workflow (Agentware 2026)

When a pull request touches Solidity files, czapWarden runs Slither and the
Foundry tests inside a locked-down sandbox, asks an LLM to triage the diff and
tool output, and posts line comments on risky changes. It never approves,
merges or pushes. It can be stopped at any moment.

> Status: scaffold. Sections below are filled in as the build lands.

## Quick start (mock mode, no keys, no Docker)

TODO: `npm install && npm start`, then what the judge should see.

## Live mode

TODO: prerequisites (Docker Desktop, GitHub token for the test repo, LLM key), `docker compose up`.

## LLM

Any OpenAI-compatible endpoint via `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`.
Built and demoed with Claude through Anthropic's OpenAI-compatible endpoint. TODO: model name and rough cost of a test run.

## How it is judged-friendly

- Run it: TODO (under 15 minutes)
- Watch it: TODO (demo video)
- Read it: `traces/` holds JSONL traces of real runs

## Honest limits

TODO: fill in with what does not work yet and failure modes we did not fix.

## License

MIT
