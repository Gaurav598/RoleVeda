// @ts-check
/**
 * lib/browser-copilot.mjs — Safe, user-controlled Playwright Browser-Assisted
 * Application Engine.
 *
 * Strict security & user-control invariants:
 *   - Uses existing `playwright` + installed system Chrome/Edge (`findLocalBrowserExecutable()`).
 *     Never downloads browser binaries.
 *   - Visible browser by default (`headless: false`). Headless mode is allowed
 *     ONLY for loopback (`127.0.0.1` / `localhost`) synthetic local tests.
 *   - Isolated temporary browser context by default. A dedicated persistent
 *     context under `data/browser-profile/` requires explicit `persistentConsent: true`.
 *   - Never reads, copies, prints, or transmits the user's existing Chrome
 *     profile, cookies, saved passwords, password manager, or session tokens.
 *   - One active browser session at a time (no concurrent or bulk applications).
 *   - Never executes arbitrary JavaScript from job pages or treats posting text
 *     as instructions.
 *   - Immediately stops and hands control to the user upon detecting CAPTCHA,
 *     anti-bot challenge, MFA, or login wall. Never solves or bypasses them.
 *   - Refuses prohibited hosts (LinkedIn, Glassdoor, Indeed, Naukri).
 *   - Prefill requires explicit user approval (`userApprovedPrefill: true`) and
 *     application state `'approved_for_prefill'`.
 *   - Structurally NEVER clicks Submit, Apply, Send, or equivalent final controls.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { findLocalBrowserExecutable } from './resume-studio.mjs';
import {
  assertAutomationUrlAllowed,
  detectAccessRestriction,
  getAdapterHints,
  mapInspectedDomFields,
  selectAtsAdapter,
} from './ats-adapters.mjs';
import { validateAnswerForField } from './answer-intelligence.mjs';

export const DEFAULT_BROWSER_PROFILE_DIR = join('data', 'browser-profile');
export const DEFAULT_ALLOWED_DOCS_DIR = join('data', 'documents');

const SUBMIT_BUTTON_NAME_RE = /\b(?:submit|apply|send(?:\s+application)?|finish|confirm\s+and\s+submit)\b/i;

/** Single in-process active browser session guard. */
let activeSession = null;

function statusFilePath(appsDir) {
  return join(resolve(appsDir), 'browser-status.json');
}

function writeBrowserStatus(appsDir, status) {
  if (!appsDir) return;
  try {
    const absRoot = resolve(appsDir);
    mkdirSync(absRoot, { recursive: true });
    if (lstatSync(absRoot).isSymbolicLink()) return;
    const safeStatus = {
      active: Boolean(status.active),
      mode: status.mode ?? null,
      adapter: status.adapter ?? null,
      application_id: status.application_id ?? null,
      url_origin: status.url_origin ?? null,
      persistent_profile: Boolean(status.persistent_profile),
      headless: Boolean(status.headless),
      last_action: status.last_action ?? null,
      handoff_required: Boolean(status.handoff_required),
      restriction_kind: status.restriction_kind ?? null,
      updated_at: new Date().toISOString(),
    };
    writeFileSync(statusFilePath(appsDir), JSON.stringify(safeStatus, null, 2) + '\n', 'utf8');
  } catch {
    // Non-fatal status telemetry error; never write tokens/cookies!
  }
}

export function getBrowserStatus(appsDir = null) {
  if (activeSession) {
    return {
      active: true,
      mode: activeSession.mode,
      adapter: activeSession.adapter,
      application_id: activeSession.applicationId,
      url_origin: activeSession.urlOrigin,
      persistent_profile: activeSession.persistentProfile,
      headless: activeSession.headless,
      last_action: activeSession.lastAction,
      handoff_required: activeSession.handoffRequired,
      restriction_kind: activeSession.restrictionKind,
      updated_at: activeSession.updatedAt,
    };
  }
  if (appsDir && existsSync(statusFilePath(appsDir))) {
    try {
      return JSON.parse(readFileSync(statusFilePath(appsDir), 'utf8'));
    } catch {
      // fall through
    }
  }
  return {
    active: false,
    mode: null,
    adapter: null,
    application_id: null,
    url_origin: null,
    persistent_profile: false,
    headless: false,
    last_action: null,
    handoff_required: false,
    restriction_kind: null,
    updated_at: null,
  };
}

export async function closeActiveBrowser(appsDir = null) {
  if (!activeSession) return { closed: false };
  const sess = activeSession;
  activeSession = null;
  try {
    if (sess.context) await sess.context.close();
    if (sess.browser) await sess.browser.close();
  } catch {
    // Already closed by user or exited
  }
  writeBrowserStatus(appsDir ?? sess.appsDir, {
    active: false,
    last_action: 'closed',
    application_id: sess.applicationId,
    adapter: sess.adapter,
  });
  return { closed: true, application_id: sess.applicationId };
}

function assertSafeAttachmentPath(filePath, allowedDocsRoot = DEFAULT_ALLOWED_DOCS_DIR) {
  const absRoot = resolve(allowedDocsRoot);
  const absFile = resolve(String(filePath ?? ''));
  if (!absFile.startsWith(absRoot + sep)) {
    throw new Error(`Attachment path escapes allowed documents root (${absRoot}): ${absFile}`);
  }
  if (!existsSync(absFile)) {
    throw new Error(`Attachment file not found: ${absFile}`);
  }
  if (lstatSync(absFile).isSymbolicLink()) {
    throw new Error(`Refusing to upload symlinked attachment: ${absFile}`);
  }
  if (!absFile.toLowerCase().endsWith('.pdf')) {
    throw new Error(`Only PDF attachments are allowed for resume/cover-letter upload: ${absFile}`);
  }
  return absFile;
}

function buildBrowserLaunchArgs() {
  return [
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
  ];
}

async function launchIsolatedBrowser({
  rawUrl,
  applicationId = null,
  persistentConsent = false,
  profileDir = DEFAULT_BROWSER_PROFILE_DIR,
  headlessForLocalTest = false,
  appsDir = null,
  executablePath = findLocalBrowserExecutable(),
}) {
  const { parsed, isLoopback } = assertAutomationUrlAllowed(rawUrl);
  if (activeSession) {
    throw new Error(
      `A browser session is already active for application "${activeSession.applicationId ?? 'unknown'}". Close it before opening another (one active application at a time).`,
    );
  }
  if (!executablePath) {
    throw new Error('No local Chrome/Chromium/Edge executable found. Refusing to auto-download browser binaries.');
  }

  // Headless mode is strictly restricted to loopback synthetic test forms!
  const headless = Boolean(headlessForLocalTest && isLoopback);
  if (headlessForLocalTest && !isLoopback) {
    throw new Error('Headless mode is disallowed for remote application URLs. Remote sessions must remain visible.');
  }

  const adapter = selectAtsAdapter(rawUrl);
  const { chromium } = await import('playwright');

  let browser = null;
  let context = null;
  let page = null;

  if (persistentConsent) {
    const absProfile = resolve(profileDir);
    mkdirSync(absProfile, { recursive: true });
    if (lstatSync(absProfile).isSymbolicLink()) {
      throw new Error(`Persistent browser profile directory must not be a symlink: ${absProfile}`);
    }
    context = await chromium.launchPersistentContext(absProfile, {
      executablePath,
      headless,
      acceptDownloads: false,
      args: buildBrowserLaunchArgs(),
    });
    page = context.pages()[0] ?? await context.newPage();
  } else {
    browser = await chromium.launch({
      executablePath,
      headless,
      args: buildBrowserLaunchArgs(),
    });
    // Isolated temporary incognito-like context (zero existing Chrome profile/cookies!)
    context = await browser.newContext({ acceptDownloads: false });
    page = await context.newPage();
  }

  activeSession = {
    browser,
    context,
    page,
    applicationId,
    adapter,
    appsDir,
    urlOrigin: parsed.origin,
    persistentProfile: Boolean(persistentConsent),
    headless,
    mode: 'visible_copilot',
    lastAction: 'launched',
    handoffRequired: false,
    restrictionKind: null,
    updatedAt: new Date().toISOString(),
  };

  if (browser) {
    browser.on('disconnected', () => {
      if (activeSession?.browser === browser) activeSession = null;
    });
  }

  writeBrowserStatus(appsDir, {
    active: true,
    mode: headless ? 'local_synthetic_test' : 'visible_copilot',
    adapter,
    application_id: applicationId,
    url_origin: parsed.origin,
    persistent_profile: Boolean(persistentConsent),
    headless,
    last_action: 'launched',
  });

  return { browser, context, page, adapter, isLoopback, parsed, headless };
}

/**
 * Pure read-only DOM snapshot function run inside the page context.
 * Extracts accessible labels, input attributes, select options, iframe srcs,
 * and visible text snippet for CAPTCHA/MFA detection. Never executes page scripts.
 */
function domInspectScript() {
  const escAttr = (v) => String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const getLabelText = (el) => {
    const id = el.getAttribute('id');
    if (id) {
      const explicit = document.querySelector(`label[for="${escAttr(id)}"]`);
      if (explicit && explicit.innerText) return explicit.innerText.trim();
    }
    const parentLabel = el.closest('label');
    if (parentLabel && parentLabel.innerText) {
      return parentLabel.innerText.trim().slice(0, 200);
    }
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((tid) => document.getElementById(tid)?.innerText ?? '').join(' ').trim();
      if (text) return text.slice(0, 200);
    }
    return '';
  };
  const getLegendText = (el) => {
    const fs = el.closest('fieldset');
    return fs?.querySelector('legend')?.innerText?.trim() ?? '';
  };
  const buildSelector = (el) => {
    const id = el.getAttribute('id');
    if (id && /^[a-zA-Z0-9_-]+$/.test(id)) return `#${id}`;
    const autoId = el.getAttribute('data-automation-id');
    if (autoId && /^[a-zA-Z0-9_-]+$/.test(autoId)) return `[data-automation-id="${autoId}"]`;
    const name = el.getAttribute('name');
    if (name && !/["\\]/.test(name)) return `${el.tagName.toLowerCase()}[name="${name}"]`;
    return null;
  };

  const controls = Array.from(document.querySelectorAll('input, textarea, select')).map((el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || (tag === 'input' ? 'text' : tag)).toLowerCase();
    const ml = el.getAttribute('maxlength');
    const parsedMax = ml && /^\d+$/.test(ml) ? Number(ml) : null;
    const options = tag === 'select'
      ? Array.from(el.querySelectorAll('option'))
        .map((o) => (o.innerText || o.getAttribute('value') || '').trim())
        .filter((o) => o && !/^--?\s*select/i.test(o))
      : [];
    return {
      tag,
      type,
      id: el.getAttribute('id') || '',
      name: el.getAttribute('name') || '',
      label: getLabelText(el),
      ariaLabel: el.getAttribute('aria-label') || '',
      legend: getLegendText(el),
      placeholder: el.getAttribute('placeholder') || '',
      required: el.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
      maxLength: parsedMax && parsedMax > 0 ? parsedMax : null,
      options,
      selector: buildSelector(el),
    };
  });

  const iframeSrcs = Array.from(document.querySelectorAll('iframe'))
    .map((f) => f.getAttribute('src') || '')
    .filter(Boolean);
  const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
  const bodyText = (document.body?.innerText || '').slice(0, 6000);
  const formCount = document.querySelectorAll('form').length;

  return { controls, iframeSrcs, hasPasswordInput, bodyText, formCount };
}

/**
 * Pure helper: match approved/pending answer records to inspected form fields.
 * Matches by exact `field_id` first, then exact `(normalized_type + original_label)`.
 * Never guesses unrelated custom questions.
 */
export function matchAnswersToFields(fields, answerRecords) {
  const byFieldId = new Map();
  const byTypeAndLabel = new Map();
  const byTypeUnique = new Map();
  const typeCounts = new Map();

  for (const rec of answerRecords ?? []) {
    if (!rec) continue;
    if (rec.field_id) byFieldId.set(String(rec.field_id), rec);
    const cat = String(rec.category ?? rec.normalized_type ?? '');
    const q = String(rec.original_question ?? '').trim().toLowerCase();
    if (cat && q) byTypeAndLabel.set(`${cat}::${q}`, rec);
    if (cat && cat !== 'unknown_custom' && cat !== 'demographic_sensitive') {
      typeCounts.set(cat, (typeCounts.get(cat) ?? 0) + 1);
      byTypeUnique.set(cat, rec);
    }
  }

  return (fields ?? []).map((field) => {
    const exactId = byFieldId.get(field.field_id);
    if (exactId) return { field, answer: exactId, match_basis: 'field_id' };
    const exactLabel = byTypeAndLabel.get(`${field.normalized_type}::${field.original_label.trim().toLowerCase()}`);
    if (exactLabel) return { field, answer: exactLabel, match_basis: 'category_and_label' };
    if (
      field.normalized_type !== 'unknown_custom'
      && field.normalized_type !== 'demographic_sensitive'
      && typeCounts.get(field.normalized_type) === 1
    ) {
      return { field, answer: byTypeUnique.get(field.normalized_type), match_basis: 'unique_category' };
    }
    return { field, answer: null, match_basis: null };
  });
}

/**
 * Open a visible browser window for manual login / inspection / user review.
 */
export async function openVisibleBrowser(rawUrl, opts = {}) {
  const { page, adapter, headless, parsed } = await launchIsolatedBrowser({
    rawUrl,
    applicationId: opts.applicationId ?? null,
    persistentConsent: Boolean(opts.persistentConsent),
    profileDir: opts.profileDir ?? DEFAULT_BROWSER_PROFILE_DIR,
    headlessForLocalTest: Boolean(opts.headlessForLocalTest),
    appsDir: opts.appsDir ?? null,
    executablePath: opts.executablePath ?? findLocalBrowserExecutable(),
  });
  await page.goto(rawUrl, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs ?? 20_000 });
  const snap = await page.evaluate(domInspectScript);
  const restriction = detectAccessRestriction(snap);
  if (activeSession) {
    activeSession.lastAction = restriction.restricted ? 'handoff_required' : 'opened';
    activeSession.handoffRequired = restriction.restricted;
    activeSession.restrictionKind = restriction.kind;
    activeSession.updatedAt = new Date().toISOString();
    writeBrowserStatus(opts.appsDir ?? activeSession.appsDir, {
      ...activeSession,
      last_action: activeSession.lastAction,
      handoff_required: restriction.restricted,
      restriction_kind: restriction.kind,
    });
  }
  return {
    status: restriction.restricted ? 'handoff_required' : 'opened',
    adapter,
    adapter_hints: getAdapterHints(adapter),
    url: parsed.href,
    headless,
    restriction,
    form_count: snap.formCount,
  };
}

/**
 * Safely inspect an application form's accessible DOM fields without filling or submitting.
 */
export async function inspectForm(rawUrl, opts = {}) {
  const reuseActive = opts.reuseActive === true && activeSession?.page;
  let page;
  let adapter;
  let openedHere = false;

  if (reuseActive) {
    assertAutomationUrlAllowed(rawUrl);
    page = activeSession.page;
    adapter = activeSession.adapter;
  } else {
    const launched = await launchIsolatedBrowser({
      rawUrl,
      applicationId: opts.applicationId ?? null,
      persistentConsent: Boolean(opts.persistentConsent),
      profileDir: opts.profileDir ?? DEFAULT_BROWSER_PROFILE_DIR,
      headlessForLocalTest: Boolean(opts.headlessForLocalTest),
      appsDir: opts.appsDir ?? null,
      executablePath: opts.executablePath ?? findLocalBrowserExecutable(),
    });
    page = launched.page;
    adapter = launched.adapter;
    openedHere = true;
  }

  try {
    await page.goto(rawUrl, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs ?? 20_000 });
    const snap = await page.evaluate(domInspectScript);
    const restriction = detectAccessRestriction(snap);
    if (restriction.restricted) {
      if (activeSession) {
        activeSession.handoffRequired = true;
        activeSession.restrictionKind = restriction.kind;
        activeSession.lastAction = 'handoff_required';
        writeBrowserStatus(opts.appsDir ?? activeSession.appsDir, activeSession);
      }
      return {
        status: 'handoff_required',
        adapter,
        url: rawUrl,
        restriction,
        fields: [],
      };
    }

    const fields = mapInspectedDomFields(snap.controls, rawUrl);
    if (activeSession) {
      activeSession.lastAction = 'inspected';
      activeSession.updatedAt = new Date().toISOString();
      writeBrowserStatus(opts.appsDir ?? activeSession.appsDir, activeSession);
    }
    return {
      status: 'inspected',
      adapter,
      adapter_hints: getAdapterHints(adapter),
      url: rawUrl,
      restriction,
      form_count: snap.formCount,
      fields,
    };
  } finally {
    if (openedHere && opts.keepOpen !== true) {
      await closeActiveBrowser(opts.appsDir ?? null);
    }
  }
}

/**
 * Prefill approved fields in an application form.
 * HARD SAFEGUARDS:
 *   - Requires `userApprovedPrefill === true` AND `appState === 'approved_for_prefill'`.
 *   - Re-checks CAPTCHA/MFA/login gate before modifying any field.
 *   - Refuses prohibited hosts, rejected/outdated/invalid answers, unapproved
 *     sensitive demographic fields, and unverified/outside-root attachments.
 *   - Structurally NEVER clicks Submit, Apply, Send, or any button control!
 */
export async function prefillForm(rawUrl, mappings, opts = {}) {
  if (opts.userApprovedPrefill !== true) {
    throw new Error('Browser prefill requires explicit user approval (userApprovedPrefill: true).');
  }
  if (opts.appState && opts.appState !== 'approved_for_prefill') {
    throw new Error(`Browser prefill requires application state "approved_for_prefill" (got "${opts.appState}").`);
  }
  assertAutomationUrlAllowed(rawUrl);

  const candidate = opts.candidate ?? null;
  const allowedDocsRoot = opts.allowedDocsRoot ?? DEFAULT_ALLOWED_DOCS_DIR;
  const reuseActive = opts.reuseActive === true && activeSession?.page;
  let page;
  let adapter;
  let openedHere = false;

  if (reuseActive) {
    page = activeSession.page;
    adapter = activeSession.adapter;
  } else {
    const launched = await launchIsolatedBrowser({
      rawUrl,
      applicationId: opts.applicationId ?? null,
      persistentConsent: Boolean(opts.persistentConsent),
      profileDir: opts.profileDir ?? DEFAULT_BROWSER_PROFILE_DIR,
      headlessForLocalTest: Boolean(opts.headlessForLocalTest),
      appsDir: opts.appsDir ?? null,
      executablePath: opts.executablePath ?? findLocalBrowserExecutable(),
    });
    page = launched.page;
    adapter = launched.adapter;
    openedHere = true;
  }

  const prefilled = [];
  const skipped = [];

  try {
    if (!reuseActive || page.url() !== rawUrl) {
      await page.goto(rawUrl, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs ?? 20_000 });
    }
    const snap = await page.evaluate(domInspectScript);
    const restriction = detectAccessRestriction(snap);
    if (restriction.restricted) {
      return {
        status: 'handoff_required',
        adapter,
        url: rawUrl,
        restriction,
        prefilled,
        skipped,
        submit_clicked: false,
      };
    }

    const hints = getAdapterHints(adapter);

    for (const item of mappings ?? []) {
      const field = item?.field;
      const answer = item?.answer;
      const attachmentPath = item?.attachment_path ?? null;

      if (!field) continue;

      // Never touch button / submit / reset / password controls!
      if (['submit', 'button', 'reset', 'image', 'hidden', 'password'].includes(field.input_type)) {
        skipped.push({ field_id: field.field_id, reason: `forbidden_control_type:${field.input_type}` });
        continue;
      }
      if (SUBMIT_BUTTON_NAME_RE.test(field.original_label) && field.input_type === 'checkbox') {
        skipped.push({ field_id: field.field_id, reason: 'requires_manual_acknowledgement' });
        continue;
      }

      // File upload (verified PDFs inside allowed docs root ONLY)
      if (field.input_type === 'file') {
        if (!attachmentPath) {
          skipped.push({ field_id: field.field_id, reason: 'no_attachment_supplied' });
          continue;
        }
        if (item.attachment_verified !== true) {
          skipped.push({ field_id: field.field_id, reason: 'attachment_not_verified' });
          continue;
        }
        const safeFile = assertSafeAttachmentPath(attachmentPath, allowedDocsRoot);
        const sel = field.selector || hints.field_hints?.resume_file?.[0] || 'input[type="file"]';
        await page.locator(sel).first().setInputFiles(safeFile, { timeout: 5_000 });
        prefilled.push({ field_id: field.field_id, kind: 'file', file: safeFile });
        continue;
      }

      if (!answer) {
        skipped.push({ field_id: field.field_id, reason: 'no_answer_mapped' });
        continue;
      }

      // Strict sensitive/demographic protection
      if (field.normalized_type === 'demographic_sensitive' && answer.approval_state !== 'approved') {
        skipped.push({ field_id: field.field_id, reason: 'sensitive_field_requires_explicit_user_approval' });
        continue;
      }

      // Validate value, char limit, approval state, and evidence
      const validation = validateAnswerForField(field, answer, candidate);
      if (!validation.valid) {
        skipped.push({ field_id: field.field_id, reason: validation.errors.map((e) => e.code).join(',') });
        continue;
      }

      const value = String(answer.approved_answer ?? answer.draft_answer ?? '');
      if (!value.trim()) {
        skipped.push({ field_id: field.field_id, reason: 'empty_value' });
        continue;
      }

      // Resolve selector safely from inspected field or adapter hints
      const candidateSelectors = [
        ...(field.selector ? [field.selector] : []),
        ...(hints.field_hints?.[field.normalized_type] ?? []),
      ];
      let filled = false;
      for (const sel of candidateSelectors) {
        const loc = page.locator(sel).first();
        if ((await loc.count()) === 0) continue;
        // Double-check live element type before filling — NEVER interact with submit/button/password!
        const tagAndType = await loc.evaluate((el) => ({
          tag: el.tagName.toLowerCase(),
          type: (el.getAttribute('type') || '').toLowerCase(),
        }));
        if (['button', 'submit', 'reset', 'image', 'hidden', 'password'].includes(tagAndType.type) || tagAndType.tag === 'button') {
          skipped.push({ field_id: field.field_id, reason: 'live_element_forbidden_type' });
          filled = true;
          break;
        }
        if (field.input_type === 'select' || tagAndType.tag === 'select') {
          await loc.selectOption({ label: value }, { timeout: 5_000 }).catch(() => loc.selectOption(value, { timeout: 5_000 }));
        } else if (field.input_type === 'checkbox' || tagAndType.type === 'checkbox') {
          const wantChecked = /^(true|yes|1|checked)$/i.test(value.trim());
          await loc.setChecked(wantChecked, { timeout: 5_000 });
        } else if (field.input_type === 'radio' || tagAndType.type === 'radio') {
          await loc.check({ timeout: 5_000 });
        } else {
          await loc.fill(value, { timeout: 5_000 });
        }
        prefilled.push({
          field_id: field.field_id,
          kind: field.input_type,
          char_count: value.length,
          answer_id: answer.answer_id ?? null,
        });
        filled = true;
        break;
      }
      if (!filled) {
        skipped.push({ field_id: field.field_id, reason: 'selector_not_found' });
      }
    }

    if (activeSession) {
      activeSession.lastAction = 'prefilled_awaiting_user_submission';
      activeSession.updatedAt = new Date().toISOString();
      writeBrowserStatus(opts.appsDir ?? activeSession.appsDir, activeSession);
    }

    // Optional read-only values verification hook for local synthetic tests
    const readback = opts.verifyReadback === true
      ? await page.evaluate(() => {
        const out = {};
        for (const el of document.querySelectorAll('input, textarea, select')) {
          const key = el.getAttribute('id') || el.getAttribute('name');
          if (!key) continue;
          const t = (el.getAttribute('type') || '').toLowerCase();
          if (['submit', 'button', 'reset', 'password', 'file'].includes(t)) continue;
          out[key] = t === 'checkbox' ? Boolean(/** @type {HTMLInputElement} */ (el).checked) : /** @type {HTMLInputElement} */ (el).value;
        }
        return {
          values: out,
          submit_count: /** @type {any} */ (window).__submitCount ?? 0,
        };
      })
      : null;

    return {
      status: 'prefilled',
      adapter,
      url: rawUrl,
      prefilled,
      skipped,
      submit_clicked: false,
      next_state: 'awaiting_user_submission',
      session_open: Boolean(opts.keepOpen === true),
      ...(readback ? { readback } : {}),
    };
  } finally {
    if (openedHere && opts.keepOpen !== true) {
      await closeActiveBrowser(opts.appsDir ?? null);
    }
  }
}
