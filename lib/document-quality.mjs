// @ts-check
/**
 * lib/document-quality.mjs — Multi-dimensional Resume Quality & ATS Report.
 *
 * Reuses:
 *   - `verify-ats.mjs` (`auditAts`) for HTML structural ATS checks
 *   - `lib/pdf-verify.mjs` (`checkPdfStructure`) for PDF binary structure checks
 *   - `pdfjs-dist/legacy/build/pdf.mjs` for cross-platform PDF page count,
 *     empty-page detection & text-layer extraction (no Poppler required!)
 *
 * Never claims universal ATS compatibility or guarantees ATS selection.
 */

import { readFileSync } from 'node:fs';
import { auditAts } from '../verify-ats.mjs';
import { checkPdfStructure } from './pdf-verify.mjs';

let cachedPdfjs = null;
async function getPdfjs() {
  if (!cachedPdfjs) {
    cachedPdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return cachedPdfjs;
}

/**
 * Inspect rendered PDF bytes using pure-JS pdfjs-dist (isEvalSupported: false).
 * Extracts text per page, counts pages, and detects empty/image-only pages.
 */
export async function inspectPdfBytes(pdfBytes) {
  const bytes = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
  const structure = checkPdfStructure(Buffer.from(bytes));
  const pdfjs = await getPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes), // clone so pdf.js worker transfer doesn't detach caller buffer
    isEvalSupported: false,
    useSystemFonts: false,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await loadingTask.promise;
    const pages = [];
    let totalChars = 0;
    const emptyPages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const text = tc.items.map((item) => ('str' in item ? item.str : '')).join(' ').replace(/\s+/g, ' ').trim();
      pages.push({ page: i, chars: text.length, preview: text.slice(0, 120) });
      totalChars += text.length;
      if (text.length < 30) emptyPages.push(i);
    }
    return {
      parsed: true,
      structure_ok: structure.ok !== false && !structure.encrypted,
      encrypted: Boolean(structure.encrypted),
      page_count: doc.numPages,
      total_text_chars: totalChars,
      empty_pages: emptyPages,
      pages,
      full_text: pages.map((p) => p.preview).join(' '),
    };
  } catch (err) {
    return {
      parsed: false,
      structure_ok: false,
      encrypted: false,
      page_count: 0,
      total_text_chars: 0,
      empty_pages: [],
      pages: [],
      error: String(err?.message || err),
    };
  } finally {
    try {
      if (typeof doc?.destroy === 'function') await doc.destroy();
      else if (typeof loadingTask?.destroy === 'function') await loadingTask.destroy();
    } catch {}
  }
}

/**
 * Produce an explainable multi-dimensional Resume Quality & ATS report.
 */
export async function analyzeResumeQuality({
  html,
  pdfPath = null,
  pdfBytes = null,
  job = null,
  verification = null,
  maxPages = 1,
} = {}) {
  const keywords = [
    ...(Array.isArray(job?.required_skills) ? job.required_skills : []),
    ...(Array.isArray(job?.preferred_skills) ? job.preferred_skills : []),
  ];

  // 1. ATS Compatibility (reusing Career-Ops verify-ats.mjs)
  const atsRaw = auditAts(html, { keywords, role: job?.job_title ?? '' });
  const atsFindings = (atsRaw.issues ?? []).map((i) => ({
    severity: i.severity,
    check: i.check,
    message: i.message,
    fix: i.fix ?? null,
  }));

  // 2. Content Quality
  const reqSkills = Array.isArray(job?.required_skills) ? job.required_skills : [];
  const prefSkills = Array.isArray(job?.preferred_skills) ? job.preferred_skills : [];
  const htmlLower = String(html ?? '').toLowerCase();
  const matchedReq = reqSkills.filter((s) => htmlLower.includes(String(s).toLowerCase()));
  const matchedPref = prefSkills.filter((s) => htmlLower.includes(String(s).toLowerCase()));
  const reqCoverage = reqSkills.length ? Math.round((matchedReq.length / reqSkills.length) * 100) : null;
  const prefCoverage = prefSkills.length ? Math.round((matchedPref.length / prefSkills.length) * 100) : null;

  let contentScore = 100;
  const contentFindings = [];
  if (reqCoverage !== null && reqCoverage < 70) {
    contentScore -= Math.round((70 - reqCoverage) * 0.4);
    contentFindings.push({ severity: 'info', code: 'REQUIRED_SKILL_GAPS', message: `Required skill coverage is ${reqCoverage}% (${matchedReq.length}/${reqSkills.length}) — only verified skills are included.` });
  }
  const warningPenalty = Math.min(25, (verification?.warning_count ?? 0) * 5);
  contentScore -= warningPenalty;
  if (verification?.error_count) {
    contentScore = Math.max(0, contentScore - verification.error_count * 15);
    contentFindings.push({ severity: 'critical', code: 'FACT_VERIFICATION_ERRORS', message: `${verification.error_count} factual verification error(s) require human review.` });
  }
  contentScore = Math.max(0, Math.min(100, contentScore));

  // 3. Document / PDF Quality
  let pdfReport = null;
  let docScore = null;
  const docFindings = [];
  const bytes = pdfBytes ?? (pdfPath ? readFileSync(pdfPath) : null);
  if (bytes) {
    pdfReport = await inspectPdfBytes(bytes);
    docScore = 100;
    if (!pdfReport.parsed || !pdfReport.structure_ok) {
      docScore = 0;
      docFindings.push({ severity: 'critical', code: 'PDF_PARSE_FAILED', message: pdfReport.error || 'PDF failed structural check or is encrypted.' });
    } else {
      if (pdfReport.total_text_chars < 200) {
        docScore -= 40;
        docFindings.push({ severity: 'critical', code: 'LOW_TEXT_LAYER', message: `Only ${pdfReport.total_text_chars} extractable characters in PDF.` });
      }
      if (pdfReport.empty_pages.length > 0) {
        docScore -= 25;
        docFindings.push({ severity: 'warning', code: 'EMPTY_PAGE', message: `Empty/near-empty page(s) detected: ${pdfReport.empty_pages.join(', ')}.` });
      }
      if (pdfReport.page_count > maxPages) {
        docScore -= 15;
        docFindings.push({ severity: 'warning', code: 'PAGE_OVERFLOW', message: `Rendered ${pdfReport.page_count} page(s), exceeding target max_pages=${maxPages}.` });
      }
    }
    docScore = Math.max(0, Math.min(100, docScore));
  }

  // Hidden/white-on-white keyword sanity check
  if (/color\s*:\s*(?:#fff(?:fff)?|white|rgba?\([^)]*,\s*0\s*\))|font-size\s*:\s*0/i.test(html)) {
    atsFindings.push({ severity: 'critical', check: 'hidden_text', message: 'Detected potential hidden or white-on-white text in HTML.', fix: 'Remove hidden text styles.' });
  }

  const overallParts = [
    { score: contentScore, weight: 0.4 },
    { score: atsRaw.score, weight: docScore !== null ? 0.4 : 0.6 },
    ...(docScore !== null ? [{ score: docScore, weight: 0.2 }] : []),
  ];
  const overallScore = Math.round(overallParts.reduce((a, b) => a + b.score * b.weight, 0) * 100) / 100;

  return {
    disclaimer: 'Advisory structural & quality assessment only; does not guarantee selection or universal ATS behavior.',
    overall_score: overallScore,
    dimensions: {
      content_quality: {
        score: contentScore,
        required_skill_coverage_pct: reqCoverage,
        preferred_skill_coverage_pct: prefCoverage,
        matched_required_skills: matchedReq,
        matched_preferred_skills: matchedPref,
        findings: contentFindings,
      },
      ats_compatibility: {
        score: atsRaw.score,
        grade: atsRaw.grade,
        findings: atsFindings,
      },
      document_quality: pdfReport ? {
        score: docScore,
        page_count: pdfReport.page_count,
        max_pages: maxPages,
        total_text_chars: pdfReport.total_text_chars,
        empty_pages: pdfReport.empty_pages,
        structure_ok: pdfReport.structure_ok,
        findings: docFindings,
      } : {
        score: null,
        note: 'PDF not rendered for this run (--no-pdf or browser unavailable).',
        findings: [],
      },
    },
  };
}
