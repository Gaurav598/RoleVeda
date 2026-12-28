// @ts-check
/**
 * lib/ats-adapters.mjs — Tested ATS form adapters (Greenhouse, Lever, Ashby,
 * Workday) + Generic Accessible-Form fallback.
 *
 * Security invariants:
 *   - Explicitly refuses prohibited hosts (LinkedIn, Glassdoor, Indeed, Naukri).
 *   - Pure DOM inspection descriptor arrays; NEVER executes page-provided JS.
 *   - Detects CAPTCHA / MFA / login walls / anti-bot challenges for immediate
 *     human handoff — never attempts solving or bypassing.
 *   - NEVER matches or clicks Submit / Apply / Send buttons!
 */

import { atsVendorOf } from '../ats-vendor.mjs';
import { normalizeFormField } from './answer-intelligence.mjs';

export const SUPPORTED_ATS_ADAPTERS = Object.freeze([
  'greenhouse',
  'lever',
  'ashby',
  'workday',
  'generic',
]);

export const PROHIBITED_AUTOMATION_HOSTS = Object.freeze([
  'linkedin.com',
  'glassdoor.com',
  'glassdoor.co.in',
  'indeed.com',
  'indeed.co.in',
  'naukri.com',
]);

const CAPTCHA_OR_GATE_RE = /\b(?:recaptcha|hcaptcha|turnstile|cf-challenge|just a moment|verify you are human|security check|two-factor|multi-factor|enter (?:the )?(?:verification|otp) code|sign in to continue|log in to apply)\b/i;

export function assertAutomationUrlAllowed(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new Error(`Invalid application URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL scheme: ${parsed.protocol}`);
  }
  // Allow http://localhost / http://127.0.0.1 ONLY for local synthetic test forms;
  // remote URLs must use HTTPS and must not hit blocked hosts.
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!isLoopback && parsed.protocol !== 'https:') {
    throw new Error(`Remote application URLs must use HTTPS: ${rawUrl}`);
  }
  if (PROHIBITED_AUTOMATION_HOSTS.some((b) => host === b || host.endsWith(`.${b}`))) {
    throw new Error(`Browser automation is prohibited on "${host}". Apply manually.`);
  }
  return { parsed, isLoopback, host };
}

export function selectAtsAdapter(rawUrl) {
  const vendor = atsVendorOf(rawUrl);
  if (vendor === 'greenhouse') return 'greenhouse';
  if (vendor === 'lever') return 'lever';
  if (vendor === 'ashby') return 'ashby';
  if (vendor === 'workday') return 'workday';
  return 'generic';
}

/**
 * Detect CAPTCHA, anti-bot challenge, MFA, or login wall from inspected DOM metadata.
 */
export function detectAccessRestriction({ bodyText = '', iframeSrcs = [], hasPasswordInput = false } = {}) {
  const hitIframe = iframeSrcs.find((s) => /recaptcha|hcaptcha|turnstile|cloudflare/i.test(String(s)));
  if (hitIframe) {
    return { restricted: true, kind: 'captcha', reason: `Detected CAPTCHA iframe (${hitIframe.slice(0, 80)}). Handing control to user.` };
  }
  if (CAPTCHA_OR_GATE_RE.test(String(bodyText ?? ''))) {
    const isAuth = /two-factor|multi-factor|verification.*code|otp|sign in to continue|log in to apply/i.test(String(bodyText));
    return {
      restricted: true,
      kind: isAuth ? 'auth_or_mfa' : 'captcha_or_bot_gate',
      reason: isAuth
        ? 'Detected login/MFA gate. Complete login manually in the visible browser window.'
        : 'Detected CAPTCHA / human-verification challenge. Stopping automation and handing control to user.',
    };
  }
  if (hasPasswordInput) {
    return { restricted: true, kind: 'login_wall', reason: 'Detected password input (manual login required).' };
  }
  return { restricted: false, kind: null, reason: null };
}

/**
 * Build deterministic CSS/role selector preferences per adapter.
 * Used for mapping inspected DOM fields cleanly without ever executing page scripts.
 */
export function getAdapterHints(adapterId) {
  switch (adapterId) {
    case 'greenhouse':
      return {
        id: 'greenhouse',
        display_name: 'Greenhouse',
        field_hints: {
          first_name: ['#first_name', 'input[name="job_application[first_name]"]'],
          last_name: ['#last_name', 'input[name="job_application[last_name]"]'],
          email: ['#email', 'input[name="job_application[email]"]'],
          phone: ['#phone', 'input[name="job_application[phone]"]'],
          resume_file: ['input[type="file"][name*="resume"]', 'input[type="file"]'],
        },
        multi_step: false,
      };
    case 'lever':
      return {
        id: 'lever',
        display_name: 'Lever',
        field_hints: {
          full_name: ['input[name="name"]'],
          email: ['input[name="email"]'],
          phone: ['input[name="phone"]'],
          location: ['input[name="location"]'],
          github_link: ['input[name="urls[GitHub]"]'],
          portfolio_link: ['input[name="urls[Portfolio]"]', 'input[name="urls[LinkedIn]"]'],
          resume_file: ['input[name="resume"]', 'input[type="file"]'],
        },
        multi_step: false,
      };
    case 'ashby':
      return {
        id: 'ashby',
        display_name: 'Ashby',
        field_hints: {
          full_name: ['input[name="_systemfield_name"]'],
          email: ['input[name="_systemfield_email"]'],
          resume_file: ['input[type="file"][name="_systemfield_resume"]', 'input[type="file"]'],
        },
        multi_step: false,
      };
    case 'workday':
      return {
        id: 'workday',
        display_name: 'Workday (multi-step manual handoff)',
        field_hints: {
          first_name: ['[data-automation-id="legalNameSection_firstName"]'],
          last_name: ['[data-automation-id="legalNameSection_lastName"]'],
          email: ['[data-automation-id="email"]'],
          phone: ['[data-automation-id="phone-number"]'],
          resume_file: ['[data-automation-id="file-upload-input-ref"]', 'input[type="file"]'],
        },
        multi_step: true,
      };
    default:
      return {
        id: 'generic',
        display_name: 'Generic Accessible Form Adapter',
        field_hints: {},
        multi_step: false,
      };
  }
}

/**
 * Convert raw DOM-inspected field objects into normalized Question records.
 * Strictly ignores Submit / Apply / Send / Reset / Button controls!
 */
export function mapInspectedDomFields(rawElements, sourceFormUrl = '') {
  const fields = [];
  for (const el of rawElements ?? []) {
    if (!el || typeof el !== 'object') continue;
    const tag = String(el.tag ?? 'input').toLowerCase();
    const type = String(el.type ?? 'text').toLowerCase();
    if (['submit', 'button', 'reset', 'image', 'hidden', 'password'].includes(type)) continue;
    const inputType = tag === 'textarea' ? 'textarea'
      : tag === 'select' ? 'select'
      : type === 'radio' ? 'radio'
      : type === 'checkbox' ? 'checkbox'
      : type === 'file' ? 'file'
      : type === 'email' ? 'email'
      : type === 'tel' ? 'tel'
      : type === 'url' ? 'url'
      : type === 'number' ? 'number'
      : type === 'date' ? 'date'
      : 'text';

    const label = el.label || el.ariaLabel || el.legend || el.placeholder || el.name || el.id || '';
    fields.push(normalizeFormField({
      field_id: el.id || el.name || undefined,
      original_label: String(label).replace(/\s*\*\s*$/, '').trim(),
      required: Boolean(el.required || /\*\s*$/.test(String(el.label ?? ''))),
      max_length: Number.isInteger(el.maxLength) && el.maxLength > 0 ? el.maxLength : null,
      input_type: inputType,
      options: Array.isArray(el.options) ? el.options : [],
      selector: el.selector ?? null,
    }, sourceFormUrl));
  }
  return fields;
}
