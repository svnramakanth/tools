/**
 * Outbound PII redaction for Datta Swami GPT.
 *
 * Strips accidentally typed personal/sensitive data (emails, phone/WhatsApp numbers,
 * payment cards, Aadhaar/PAN/SSN IDs, bank details, passwords/OTPs/API keys, URL credentials)
 * from user-supplied inputs BEFORE they reach external LLM APIs or embedding services,
 * while strictly avoiding false positives on spiritual corpus numbers, dates, verse citations,
 * and universal-spirituality.in URLs.
 */

const URL_SPAN_RE = /https?:\/\/[^\s<>'"\])]+/giu;
const URL_CREDS_RE = /\b(https?:\/\/)([^/\s:@]{1,128}):([^/\s@]{1,128})@/giu;

// Known API keys, JWTs, and auth bearer tokens
const TOKEN_PATTERNS = [
  /\bAIza[0-9A-Za-z_-]{20,}\b/gu,
  /\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/gu,
  /\bsk-(?:proj-)?[0-9A-Za-z_-]{20,}\b/gu,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{24,}\b/gu,
  /\bgithub_pat_[0-9A-Za-z_]{24,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/giu,
];

// Explicitly labeled secrets (password, OTP, UPI/ATM PIN, CVV, API key, etc.)
// Keeps the surrounding label so user intent stays readable while masking the value.
const LABELED_SECRET_RE = /(\b(?:(?:my|our|the)\s+)?(?:password|passwd|passcode|pwd|upi\s+pin|atm\s+pin|m[-\s]?pin|cvv|cvc|otp|one[-\s]?time\s+password|api[-\s]?key|secret[-\s]?key|access[-\s]?token|auth[-\s]?token)\b\s*(?:is|=|:|-)\s*['"]?)([^\s,;'"\)\]]{3,80})(['"]?)/giu;

// Explicitly labeled bank account numbers
const LABELED_BANK_ACCOUNT_RE = /(\b(?:bank\s+)?(?:account|a\/c|acct)\s*(?:number|no\.?|num|#)?\s*(?:is|=|:|-)\s*)(\d[\d\s-]{7,19}\d)/giu;

// Standard email addresses
const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}\b/gu;

// Candidate payment card sequences (13-19 digits, optional single space or hyphen between groups)
const CARD_CANDIDATE_RE = /(?<![\dA-Za-z])\d(?:[\s-]?\d){12,18}(?![\dA-Za-z])/gu;

// US SSN (XXX-XX-XXXX, excluding invalid area/group/serial numbers)
const US_SSN_RE = /(?<![\d-])(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/gu;

// Indian PAN (5 uppercase letters + 4 digits + 1 uppercase letter)
const INDIAN_PAN_UPPER_RE = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/gu;
const INDIAN_PAN_LABELED_RE = /(\bpan(?:\s+(?:card|no\.?|number))?\s*(?:is|=|:|-)?\s*)([A-Za-z]{5}[0-9]{4}[A-Za-z])\b/giu;

// Indian Aadhaar: formatted 4-4-4 starting with 2-9, OR 12 digits explicitly preceded by aadhaar/aadhar/uidai
const AADHAAR_FORMATTED_RE = /(?<![\d-])([2-9]\d{3}[\s-]\d{4}[\s-]\d{4})(?![\d-])/gu;
const AADHAAR_LABELED_RE = /(\b(?:aadhaar|aadhar|uidai)(?:\s+(?:card|no\.?|number))?\s*(?:is|=|:|-)?\s*)([2-9]\d{11})\b/giu;

// Indian IFSC code (4 uppercase bank letters + '0' + 6 alphanumeric branch chars containing at least 1 digit)
const INDIAN_IFSC_RE = /\b[A-Z]{4}0(?=[A-Z0-9]*\d)[A-Z0-9]{6}\b/gu;

// Phone number candidate matcher (validated strictly in JS to prevent false positives)
const PHONE_CANDIDATE_RE = /(?<![\dA-Za-z])(?:(?:\+?[0-9]{1,3}[\s.-]?)?\(\d{2,4}\)[\s.-]?\d(?:[\s.-]*\d){5,10}|\+?[0-9](?:[\s().-]*[0-9]){7,14})(?![\dA-Za-z])/gu;
const PHONE_CONTEXT_BEFORE_RE = /\b(?:phone|mobile|mob\.?|cell|call|whatsapp|wa|contact|tel\.?|telephone|ph\.?|number|no\.?|reach|ping|text|sms)\b(?:\s+(?:me|us|him|her|on|at|is|to|for|my|our|number|no\.?)){0,4}[\s:=,(-]{0,12}$/iu;

function findUrlRanges(text) {
  const ranges = [];
  URL_SPAN_RE.lastIndex = 0;
  let match;
  while ((match = URL_SPAN_RE.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

function insideRanges(start, end, ranges) {
  for (const [rs, re] of ranges) {
    if (start >= rs && end <= re) return true;
  }
  return false;
}

function passesLuhn(digits) {
  if (!/^\d{13,19}$/u.test(digits)) return false;
  // Reject trivial repeated digits like 0000000000000000
  if (/^(\d)\1+$/u.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function looksLikeDateOrYearRange(raw) {
  const s = raw.trim();
  // YYYY-MM-DD, DD-MM-YYYY, MM/DD/YYYY, YYYY.MM.DD
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/u.test(s)) return true;
  if (/^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/u.test(s)) return true;
  // Year range like 1947-2026 or 1990 - 2025
  if (/^(?:1\d{3}|20\d{2})\s*-\s*(?:1\d{3}|20\d{2})$/u.test(s)) return true;
  return false;
}

function looksLikePhoneNumber(raw, beforeText) {
  const trimmed = raw.trim();
  if (looksLikeDateOrYearRange(trimmed)) return false;
  // Reject dotted numeric strings without + unless standard 3-3-4 (avoids IP/version/verse refs)
  if (trimmed.includes('.') && !trimmed.startsWith('+') && !/^\d{3}\.\d{3}\.\d{4}$/u.test(trimmed)) {
    return false;
  }
  const digits = trimmed.replace(/\D/gu, '');
  if (digits.length < 8 || digits.length > 15) return false;

  // 1. Explicit international format starting with '+' (e.g. +91 98765 43210, +1 (415) 555-2671)
  if (trimmed.startsWith('+')) {
    return digits.length >= 9 && digits.length <= 15;
  }

  // 2. Indian 10-digit mobile number starting with 6-9 (with or without spaces/hyphens)
  if (digits.length === 10 && /^[6-9]/u.test(digits)) {
    return true;
  }

  // 3. Indian mobile with leading 0 (11 digits) or 91 (12 digits)
  if (digits.length === 11 && /^0[6-9]/u.test(digits)) {
    return true;
  }
  if (digits.length === 12 && /^91[6-9]/u.test(digits)) {
    return true;
  }

  // 4. Clearly formatted 10-digit or 11-digit North American / standard phone numbers:
  //    (415) 555-2671, 415-555-2671, 415.555.2671, 1-800-555-0199
  if (/^(?:\(\d{3}\)\s*\d{3}[\s.-]\d{4}|\d{3}[.-]\d{3}[.-]\d{4}|1[\s.-]\d{3}[\s.-]\d{3}[\s.-]\d{4})$/u.test(trimmed)) {
    return true;
  }

  // 5. Phone/landline preceded by explicit phone context keyword (e.g. "call me at 040-23456789")
  if (PHONE_CONTEXT_BEFORE_RE.test(beforeText)) {
    return digits.length >= 8 && digits.length <= 15;
  }

  return false;
}

/**
 * Strip accidental PII from a single string.
 * Returns { text, redactedCount, types } — NEVER exposes redacted raw values.
 */
function stripPii(input) {
  if (typeof input !== 'string' || !input) {
    return { text: typeof input === 'string' ? input : '', redactedCount: 0, types: [] };
  }

  let text = input;
  let redactedCount = 0;
  const typeSet = new Set();

  const record = (type) => {
    redactedCount += 1;
    typeSet.add(type);
  };

  // 1. Embedded URL credentials (https://user:pass@host -> https://[REDACTED_CREDENTIAL]@host)
  text = text.replace(URL_CREDS_RE, (_m, proto) => {
    record('credential');
    return `${proto}[REDACTED_CREDENTIAL]@`;
  });

  // 2. Known API keys, JWTs, Bearer tokens
  for (const pattern of TOKEN_PATTERNS) {
    text = text.replace(pattern, (match) => {
      if (match.includes('[REDACTED_')) return match;
      record('secret');
      return /^Bearer\s+/iu.test(match) ? 'Bearer [REDACTED_SECRET]' : '[REDACTED_SECRET]';
    });
  }

  // 3. Explicitly labeled secrets (password, OTP, ATM/UPI PIN, CVV, API key)
  text = text.replace(LABELED_SECRET_RE, (full, prefix, value, suffix) => {
    if (!value || value.includes('[REDACTED_')) return full;
    record('secret');
    return `${prefix}[REDACTED_SECRET]${suffix}`;
  });

  // 4. Explicitly labeled bank account numbers
  text = text.replace(LABELED_BANK_ACCOUNT_RE, (full, prefix, value) => {
    const digits = value.replace(/\D/gu, '');
    if (digits.length < 9 || digits.length > 20) return full;
    record('bank_account');
    return `${prefix}[REDACTED_BANK_ACCOUNT]`;
  });

  // 5. Email addresses
  text = text.replace(EMAIL_RE, () => {
    record('email');
    return '[REDACTED_EMAIL]';
  });

  // Snapshot URL ranges so numeric IDs/cards/phones do not mangle legitimate website URLs.
  let urlRanges = findUrlRanges(text);

  // 6. Payment cards (13-19 digits passing Luhn checksum)
  text = text.replace(CARD_CANDIDATE_RE, (match, offset) => {
    const trimmed = match.trim();
    const start = offset + match.indexOf(trimmed);
    const end = start + trimmed.length;
    if (insideRanges(start, end, urlRanges)) return match;
    const digits = trimmed.replace(/\D/gu, '');
    if (!passesLuhn(digits)) return match;
    record('card');
    return match.replace(trimmed, '[REDACTED_CARD]');
  });

  urlRanges = findUrlRanges(text);

  // 7. US SSN
  text = text.replace(US_SSN_RE, (match, offset) => {
    if (insideRanges(offset, offset + match.length, urlRanges)) return match;
    record('id');
    return '[REDACTED_ID]';
  });

  // 8. Indian PAN (labeled first, then strict uppercase)
  text = text.replace(INDIAN_PAN_LABELED_RE, (full, prefix, value, offset) => {
    if (insideRanges(offset, offset + full.length, urlRanges)) return full;
    if (!value || value.includes('[REDACTED_')) return full;
    record('id');
    return `${prefix}[REDACTED_ID]`;
  });
  text = text.replace(INDIAN_PAN_UPPER_RE, (match, offset) => {
    if (insideRanges(offset, offset + match.length, urlRanges)) return match;
    record('id');
    return '[REDACTED_ID]';
  });

  // 9. Indian Aadhaar (labeled 12-digit + formatted 4-4-4)
  text = text.replace(AADHAAR_LABELED_RE, (full, prefix, _val, offset) => {
    if (insideRanges(offset, offset + full.length, urlRanges)) return full;
    record('id');
    return `${prefix}[REDACTED_ID]`;
  });
  text = text.replace(AADHAAR_FORMATTED_RE, (match, _grp, offset) => {
    if (insideRanges(offset, offset + match.length, urlRanges)) return match;
    record('id');
    return '[REDACTED_ID]';
  });

  // 10. Indian IFSC code
  text = text.replace(INDIAN_IFSC_RE, (match, offset) => {
    if (insideRanges(offset, offset + match.length, urlRanges)) return match;
    record('bank_code');
    return '[REDACTED_BANK_CODE]';
  });

  urlRanges = findUrlRanges(text);

  // 11. Phone / Mobile / WhatsApp numbers (JS-validated to prevent spiritual/date false positives)
  text = text.replace(PHONE_CANDIDATE_RE, (match, offset, fullStr) => {
    if (insideRanges(offset, offset + match.length, urlRanges)) return match;
    const beforeText = fullStr.slice(Math.max(0, offset - 40), offset);
    if (!looksLikePhoneNumber(match, beforeText)) return match;
    record('phone');
    return '[REDACTED_PHONE]';
  });

  return {
    text,
    redactedCount,
    types: [...typeSet].sort(),
  };
}

function sanitizeValueRecursive(value, acc) {
  if (typeof value === 'string') {
    const res = stripPii(value);
    acc.redactedCount += res.redactedCount;
    for (const t of res.types) acc.types.add(t);
    return res.text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueRecursive(item, acc));
  }
  if (value && typeof value === 'object') {
    const copy = {};
    for (const [k, v] of Object.entries(value)) {
      copy[k] = sanitizeValueRecursive(v, acc);
    }
    return copy;
  }
  return value;
}

/**
 * Sanitize all user-originated turn inputs (question, conversation messages, memory)
 * while leaving retrieved corpus evidence (priorEvidence) untouched.
 */
function sanitizeTurnInput({ question = '', context = {} } = {}) {
  const acc = { redactedCount: 0, types: new Set() };
  const qRes = stripPii(String(question || ''));
  acc.redactedCount += qRes.redactedCount;
  for (const t of qRes.types) acc.types.add(t);

  const rawCtx = (context && typeof context === 'object' && !Array.isArray(context)) ? context : {};
  const messages = Array.isArray(rawCtx.messages)
    ? rawCtx.messages.map((m) => {
      if (!m || typeof m !== 'object') return m;
      if (typeof m.content !== 'string') return { ...m };
      const res = stripPii(m.content);
      acc.redactedCount += res.redactedCount;
      for (const t of res.types) acc.types.add(t);
      return { ...m, content: res.text };
    })
    : [];

  const memory = (rawCtx.memory && typeof rawCtx.memory === 'object' && !Array.isArray(rawCtx.memory))
    ? sanitizeValueRecursive(rawCtx.memory, acc)
    : {};

  // Preserve priorEvidence verbatim so published corpus excerpts and offsets remain intact.
  const priorEvidence = Array.isArray(rawCtx.priorEvidence) ? rawCtx.priorEvidence : [];

  return {
    question: qRes.text,
    context: {
      ...rawCtx,
      messages,
      memory,
      priorEvidence,
    },
    pii: {
      redactedCount: acc.redactedCount,
      types: [...acc.types].sort(),
    },
  };
}

module.exports = {
  stripPii,
  sanitizeTurnInput,
  passesLuhn,
};
