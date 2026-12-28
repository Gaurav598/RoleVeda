# Evaluation Pipeline — Two-Stage Local Architecture

**Modules:** `lib/eval-schemas.mjs`, `lib/job-evaluator.mjs`, `scripts/run-local-eval.mjs`  
**Legacy Coexistence:** Does **not** pass the ~24.7K-token `modes/oferta.md` into local models and leaves legacy `ollama-eval.mjs` untouched.

---

## 1. Pipeline Stages

```text
Synthetic Profile (JSON) + Job Description (Text/HTML)
        │
        ▼
[1] Input Validation (profile schema, JD length bounds: 40..24,000 chars)
        │
        ▼
[2] Posting Sanitization (posting-guard.mjs + lib/untrusted-input.mjs)
        │
        ▼
[3] Stage A — Deterministic Triage (zero LLM, <5 ms)
      • Extracts: jobTitle, company, requiredQualifications, preferredQualifications,
                  yearsExperienceRequired, location, workMode, salary,
                  workAuthorizationRequirements, missingFields
      • Computes authoritative eligibility using ONLY:
          requirement_passed | requirement_failed | unverified
      • Flags prompt-injection signals (posting-guard verdict + override regex cues)
        │
        ▼
[4] Stage B — Local Ollama Inference (`lib/ollama-client.mjs`)
      • Default: ornith-1.5:9b, num_ctx: 8192, temperature: 0, maxConcurrency: 1
      • Compact prompt (~782 tokens measured; zero modes/oferta.md)
      • `think`: false (default fast mode) or true (deep eligibility/evidence reasoning)
      • Strict JSON Schema (`STAGE_B_EVAL_JSON_SCHEMA`) + `validateStageBSchema()`
      • Zero tools, zero shell, zero cloud fallback
        │
        ▼
[5] Deterministic Anti-Hallucination & Policy Gate
      • Every `direct` / `partial` skill MUST cite real candidate `evidence_id`s
      • Excluded skills (`profile.excludedSkills`) are rejected & downgraded to `missing`
      • Unknown / empty `evidence_id`s are rejected & downgraded to `missing`
      • `partial`-level profile evidence cannot be overstated as `direct`
      • Stage A `requirement_failed` vetoes override LLM recommendation -> `ineligible`
      • Stage A injection flags force `injection_detected: true`
        │
        ▼
[6] Atomic Local Persistence (`reports/local-eval-{company}-{role}-{date}.{json,md}`)
```

---

## 2. Candidate Profile Schema (`test-fixtures/local-eval/synthetic-profile.json`)

Every verifiable claim carries a short deterministic ID (`ev-1`, `ev-2`, ...). This keeps prompts tiny and prevents duplicating full resume prose across evaluations:

- `id`, `label`, `location`, `yearsExperience`, `education`
- `workAuthorization`: `{ authorizedCountries[], notAuthorizedCountries[], requiresSponsorship[] }`
- `skills[]`: `{ id, name, level: "direct" | "partial", evidence }` (max 120 entries)
- `excludedSkills[]`: explicit do-not-claim list enforced deterministically post-model

---

## 3. Running the Workflow

```powershell
# Default synthetic match check (no --think, fast)
node scripts/run-local-eval.mjs --model ornith-1.5:9b --unload

# Deep reasoning mode (measured 10/10 evidence grounding in Phase 1B & 1C)
node scripts/run-local-eval.mjs `
  --profile test-fixtures/local-eval/synthetic-profile.json `
  --jd test-fixtures/local-eval/synthetic-jd-match.txt `
  --model ornith-1.5:9b --think --num-ctx 8192 --max-tokens 2048 --unload
```
