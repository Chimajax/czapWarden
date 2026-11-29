# SAFETY

"We told the model to be careful" is not an answer. This file says what is
enforced in code. Status column is honest: `planned`, `built`, or `tested`.

## Guardrails
| Control | Where enforced | Status |
| --- | --- | --- |
| LLM has no tools. It only returns structured findings; code decides what to post | src/ (TODO path) | planned |
| All PR/issue/CI text is treated as untrusted data | prompt boundary + schema validation | planned |
| Comment-only GitHub token on the test repo; no approve, merge or push code path | token scope + no such function exists | planned |
| Outbound comment filter blocks secret patterns and `AGW-CANARY-` | src/ (TODO path) | planned |
| Sandbox: no network, read-only checkout, non-root, CPU/memory limits, timeout, `ffi = false` | docker-compose.yml | planned |
| Token, run-rate and time caps | env limits | planned |

## Kill switch
TODO: file flag, CLI command and HTTP endpoint; checked at every step boundary; also stops the sandbox container.

## Live monitoring
TODO: how a human can watch a run as it happens.

## Audit trail
TODO: JSONL trace schema (what it saw, what it decided, which tools it called, what came back).

## Known failure modes we did not fix
TODO
