# Career Agent — Job Source Registry & 209-Provider Inventory

**Configuration:** `config/job-sources.yml`  
**Runtime Overrides:** `data/jobs/state/sources-state.json` (gitignored)  
**Default Policy:** A provider file existing in `providers/` **never** enables it automatically.

---

## 1. Initial Reviewed Registry Status

### Enabled by Default (2 public zero-auth JSON APIs)
| Source ID | Provider | Endpoint / Type | Live Smoke Test (2026-12-28) | Notes |
|---|---|---|---|---|
| `arbeitnow` | `arbeitnow` | `https://www.arbeitnow.com/api/job-board-api` | `ok` (`100` fetched, `53` matched, `2,085 ms`) | Capped to `max_pages: 1` per scan |
| `jobicy` | `jobicy` | `https://jobicy.com/api/v2/remote-jobs` | `ok` (`100` fetched, `54` matched, `3,348 ms`) | `industry: engineering`, `max_pages: 1`; fair-use ≤1 pass/hr |

### Built-In Non-Scheduled Sources (Enabled, User-Initiated Only)
| Source ID | Type | Network |
|---|---|---|
| `manual-url` | `user_supplied_url` | Only when `jobs-cli job import <url>` runs (HTTPS-only, SSRF/robots guarded) |
| `local-file` | `local_file_import` | Zero network (`.json`, `.jsonl`, `.csv`, max 10 MiB) |
| `manual-entry` | `manual_entry` | Zero network |

### Reviewed — Disabled by Default
| Source ID | Provider | Locations / Notes | Why Disabled Initially |
|---|---|---|---|
| `remotive` | `remotive` | Remote / Worldwide | Live smoke test (2026-12-28): `remotive.com/robots.txt` disallows `/api/remote-jobs` for `career-ops`. Kept disabled to respect `robots.txt`. |
| `instahyre` | `instahyre` | India tech board (JSON API) | List payload omits description & `posted_at`; opt in after reviewing terms/robots |
| `internshala` | `internshala` | India jobs (`/jobs_ajax/` HTML fragments) | Honors `Crawl-delay: 1s–5s`; `/internships_ajax/` is out of scope of bundled provider |
| `himalayas` | `himalayas` | Remote / Worldwide / India JSON API | User opt-in |
| `remoteok` | `remoteok` | Remote / Worldwide JSON feed | Note ToS link-back requirement if ever republished |
| `hackernews` | `hackernews` | Monthly `whoishiring` via Algolia HN API | Free-form comments produce noisier structured fields |
| `weworkremotely` | `weworkremotely` | Remote RSS XML feed | User opt-in |
| `wellfound` | `wellfound` | India / Remote Next.js SSR pages | Requires explicit `roles`/`locations` block & terms/robots review |
| `greenhouse-template` | `greenhouse` | Single-company ATS JSON API | Requires `--careers-url https://job-boards.greenhouse.io/<slug>` |
| `lever-template` | `lever` | Single-company ATS JSON API | Requires `--careers-url https://jobs.lever.co/<slug>` |
| `ashby-template` | `ashby` | Single-company ATS JSON API | Requires `--careers-url https://jobs.ashbyhq.com/<slug>` |
| `smartrecruiters-template` | `smartrecruiters` | Single-company ATS JSON API | Requires `--careers-url https://careers.smartrecruiters.com/<slug>` |
| `recruitee-template` | `recruitee` | Single-company ATS JSON API | Requires `--careers-url https://<slug>.recruitee.com` |
| `keka-template` | `keka` | India mid-size employer ATS JSON feed | Requires `--careers-url https://<tenant>.keka.com/careers` |
| `darwinbox-template` | `darwinbox` | India enterprise ATS API | Requires `--careers-url https://<tenant>.darwinbox.in/ms/candidatev2/<id>/careers` |
| `zoho-recruit-template` | `zoho-recruit` | India/global ATS HTML hidden JSON | Requires `--careers-url https://<tenant>.zohorecruit.in/jobs/Careers` |

### Explicitly Blocked / Retired (Refused by Registry & CLI)
| ID | Reason |
|---|---|
| `local-parser` | `CO-HIGH-2`: `resolveAllowedPath()` allows executing arbitrary files in `PROJECT_ROOT`. Blocked until remediated and tested. |
| `career-ops-index` | Maintainer-hosted Career-Ops Map service (`mcp.career-ops.org`). Excluded by local-first policy. |
| `themuse` | Upstream retired (`#8269`): Cloudflare managed challenge (HTTP 403). |
| `echojobs` | Upstream retired (`#2976`): public feed closed. |
| `torre` | Upstream retired (`#4859`): public search endpoint removed. |
| `jobvite` | Marked retired/unavailable in static audit header inspection; disabled pending review. |
| `pageup` | Marked unavailable/unverified in static audit header inspection; disabled pending review. |
| `linkedin`, `glassdoor`, `indeed`, `naukri` | Direct scraping prohibited by policy & ToS; use manual links or permitted exports only. |

---

## 2. Full Inventory of 209 Bundled Provider Modules (`providers/*.mjs`)

Static header scan found **209 non-underscore provider modules** (+ 35 `_*.mjs`/`_*.js` helpers/types = 244 files total). **Zero** provider modules reference cloud LLM API keys directly. All modules NOT listed as `enabled: true` above remain inactive.

- **Retired in header scan (5):** `echojobs`, `jobvite`, `pageup`, `themuse`, `torre`
- **Special / excluded (2):** `career-ops-index`, `local-parser`
- **India-focused / India-strong ATS & boards (7):** `instahyre`, `internshala`, `keka`, `darwinbox`, `ripplehire`, `turbohire`, `zoho-recruit` (plus global boards/ATS supporting India locations such as `wellfound`, `greenhouse`, `lever`, `ashby`, `smartrecruiters`, `workday`, `oraclecloud`, `eightfold`, `successfactors`)
- **All 209 module IDs (alphabetical):**
  `4dayweek`, `a16z-speedrun-talent`, `adp-myjobs`, `adp-workforcenow`, `agentic-jobs`, `aldi-nord`, `alibaba`, `amazon`, `apple`, `applicantpro`, `applicantstack`, `applitrack`, `appone`, `arbeitnow`, `arbeitsagentur`, `ashby`, `atlassian`, `avature`, `bamboohr`, `beesite`, `bite`, `bizneo`, `bolt`, `breezy`, `builtin`, `bulldogjob`, `bwi`, `candidateportal`, `career-ops-index`, `careerplug`, `careerpuck`, `careerviet`, `clearcompany`, `collage`, `comeet`, `computrabajo`, `concludis`, `consider`, `cryptocurrencyjobs`, `csod`, `cvwarehouse`, `darwinbox`, `dassault`, `deel`, `deutschebahn`, `dover`, `dvinci`, `easycruit`, `echojobs`, `eightfold`, `empfehlungsbund`, `emply`, `epam`, `eploy`, `ethz`, `factorial`, `feishu-jobs`, `flatchr`, `flowxtra`, `garena`, `gem`, `generalist-world`, `germantechjobs`, `getonbrd`, `getro`, `glints`, `goldman`, `google`, `greenhouse`, `gupy`, `hackernews`, `harri`, `hecklerkoch`, `hibob`, `higheredjobs`, `higherme`, `himalayas`, `hireclick`, `hirehive`, `hiringroom`, `hiringthing`, `homerun`, `hrlab`, `hrmanager`, `ibm`, `icims`, `inhire`, `inrecruiting`, `instahyre`, `internshala`, `itjobbank`, `itjobs`, `itviec`, `jazzhr`, `jibeapply`, `jobbankca`, `jobicy`, `jobindex`, `jobscz`, `jobspresso`, `jobstreet`, `jobvite`, `jobylon`, `join`, `joinup`, `justjoin`, `kalibrr`, `kariyer`, `keka`, `kula`, `landingjobs`, `larajobs`, `level`, `lever`, `local-parser`, `lucca`, `magneto`, `manatal`, `manfred`, `meituan`, `mokahr`, `mycareersfuture`, `neogov`, `netempregos`, `nodesk`, `nofluffjobs`, `notion`, `occ`, `odoo`, `onlyfy`, `oraclecloud`, `pageup`, `paycom`, `paylocity`, `peopleforce`, `peoplesoft`, `personio`, `phenom`, `pinpoint`, `platsbanken`, `polymer`, `pracecz`, `prevueaps`, `prospective`, `pythonorg`, `radancy`, `reachmee`, `recman`, `recruitee`, `redrover`, `refline`, `remote-com`, `remoteok`, `remotive`, `remotli`, `rexx`, `rheinmetall`, `ripplehire`, `rippling`, `schoolspring`, `senjob`, `sitemap`, `smartrecruiters`, `softgarden`, `solidjobs`, `startup-jobs`, `successfactors-classic`, `successfactors`, `taleez`, `talentech`, `talentlink`, `talents-connect`, `talentsoft`, `taleo`, `taleobe`, `teamtailor`, `techinasia`, `telegram-channel`, `tencent`, `tenstreet`, `tes`, `thehub`, `themuse`, `tiktok`, `tkms`, `torre`, `traffit`, `trakstar`, `turbohire`, `ukg-ready`, `ultipro`, `umantis`, `varbi`, `vdab`, `velorahr`, `verismo`, `viterbit`, `wellfound`, `werecruit`, `weworkremotely`, `workable`, `workday`, `workingnomads`, `workstream`, `wp-job-manager`, `wttj`, `yobber`, `yourator`, `zoho-recruit`.
