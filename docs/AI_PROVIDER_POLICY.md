# Career Agent — AI Provider Policy

**Effective:** Phase 1B (2026-12-28)  
**Config File:** `config/ai-providers.json`  
**Enforcement Module:** `lib/provider-policy.mjs` (zero external dependencies)  
**Tests:** `tests/provider-policy.test.mjs`

---

## 1. Initial Policy Table

| Provider ID | Kind | Default Enabled | Requires Credential | Credential Env Var | Preserved Source Modules |
|---|---|---:|---:|---|---|
| **`ollama`** | `local-http` (`http://127.0.0.1:11434`) | **`true`** | `false` | `null` | `lib/ollama-client.mjs`, `ollama-eval.mjs` |
| `openai` | `remote-api` | **`false`** | `true` | `OPENAI_API_KEY` | `openai-eval.mjs`, `openai-tailor.mjs` |
| `gemini` | `remote-api` | **`false`** | `true` | `GEMINI_API_KEY` | `gemini-eval.mjs`, `batch-evaluate-gemini.mjs` |
| `openrouter` | `remote-api` | **`false`** | `true` | `OPENROUTER_API_KEY` | `openrouter-runner.mjs` |
| `anthropic` | `remote-api` | **`false`** | `true` | `ANTHROPIC_API_KEY` | *(none directly; legacy CLI only)* |

All existing remote provider source files and dependencies are **preserved unmodified** on disk for possible future opt-in use—none were deleted, stubbed out, or rewritten.

---

## 2. Hard Policy Invariants

1. **Default provider is local Ollama:** `defaultProvider: "ollama"`.
2. **No automatic fallback:** `allowAutomaticFallback: false` is enforced structurally by `validateProviderPolicy()`. Selecting an unknown, disabled, or unconfigured provider throws `ProviderPolicyError` and **never** retries through another provider.
3. **Dual-gate activation for remote providers:** Activating a remote provider requires **BOTH**:
   - Explicit `enabled: true` in `config/ai-providers.json`, **AND**
   - A non-empty provider-specific credential in the runtime environment (`credentialEnv`).
4. **Env keys never auto-enable providers:** Setting `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `ANTHROPIC_API_KEY` in the shell or `.env` has **zero effect** while `enabled: false`.
5. **Zero literal secrets in config:** `validateProviderPolicy()` rejects `apiKey`, `token`, or `secret` fields inside `config/ai-providers.json`.
6. **Per-provider credential isolation:** `getProviderScopedEnv(providerId, sourceEnv)` returns **only** the single selected provider's credential variable and its declared optional non-secret config vars (`OPENAI_BASE_URL`, `OPENAI_MODEL`, `GEMINI_MODEL`, `CAREER_OPS_MODEL`, `ANTHROPIC_MODEL`). No other provider key or unrelated secret is ever forwarded.
7. **Coding-agent CLIs are NOT equivalent to API providers:** `allowCodingCliWorkflows: false`. `assertNotCodingCliWorkflow()` blocks all 12 inherited coding CLIs (`claude`, `codex`, `gemini`, `kimi`, `opencode`, `pi`, `copilot`, `qwen`, `antigravity`, `grok`, `hermes`, `omp`) from application workflows because general-purpose coding agents have filesystem/shell surfaces that exceed a direct HTTP inference API boundary.

---

## 3. Why Legacy `web/` Key Forwarding Must Remain Disabled

As identified in `SECURITY_AUDIT.md` (`CO-HIGH-3`, `CO-HIGH-4`, `CO-MED-9`), the inherited `web/` dashboard's `withSavedProviderEnv()` loads all 4 provider API keys into every spawned CLI child process, 7 of 12 web CLIs run unfenced, and `resolveCliOrFallback()` silently substitutes an available CLI. Phase 1B keeps `web/` disabled and establishes `lib/provider-policy.mjs` as the future single gate for all provider selection.
