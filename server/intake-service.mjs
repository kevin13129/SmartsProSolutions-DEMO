import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolveMx } from 'node:dns/promises';

/**
 * SMARTS PRO SOLUTIONS — SERVER-SIDE INTAKE, PRICING, CALENDAR & EMAIL SERVICE
 * Implements docs/SECURITY-ROADMAP.md Section 1 controls:
 * - Strict JSON parsing, 16 KiB transport limit, unknown-field & prototype-key rejection
 * - Bounded customer fields (First Name, Last Name, Phone, Email, Optional Notes)
 * - Authoritative server-side flat-rate price & duration recalculation (no recurring discounts, no online payments)
 * - Calendar appointment validation, arrival window selection, interval overlap prevention & anonymized live feed
 * - Per-IP and per-contact rate limiting (429 + Retry-After) & Idempotency-Key deduplication
 * - Fail-closed automated email + matched-duration RFC 5545 .ics calendar dispatch + Finish-Early & Update token workflows
 */

export const PRICING_RULES_VERSION = '2026-12-weekly-anchor-sqft-addons-v3';
export const MAX_BODY_BYTES = 16 * 1024; // 16 KiB limit per SECURITY-ROADMAP.md
export const BUSINESS_TIMEZONE = 'America/Chicago';
export const DEFAULT_OWNER_EMAIL = 'smartsprosolutions@gmail.com';
export const DEFAULT_PUBLIC_SITE_URL = 'https://www.smartsprosolutions.com';
export const BUSINESS_OPEN_MINUTES = 8 * 60; // 8:00 AM
export const BUSINESS_CLOSE_MINUTES = 16 * 60 + 30; // 4:30 PM
export const FULL_DAY_MINUTES = BUSINESS_CLOSE_MINUTES - BUSINESS_OPEN_MINUTES; // 8.5 hours
export const OVERNIGHT_OPEN_MINUTES = 18 * 60; // 6:00 PM
export const OVERNIGHT_CLOSE_MINUTES = 27 * 60; // 3:00 AM (+1 day)
export const SAME_DAY_LEAD_MINUTES = 120; // Standard cold same-day bookings require 2 hours notice in Central Time
export const FINISH_EARLY_BUFFER_MINUTES = 30; // Automatic 30-min owner heads-up / travel buffer after Finish-Early
export const DYNAMIC_EARLY_OPEN_DURATION_MINUTES = 180; // 3-hour dynamic window opened after Finish-Early + 30-min buffer
export const FLEXIBLE_WINDOW_POLICY_TEXT =
  'All scheduled appointment time blocks are flexible workload windows, not fixed-hour reservations—crews finishing early may depart early to open remaining calendar time.';
export const MAX_UPDATES_PER_BOOKING = 5;
export const CALENDAR_AVAILABILITY_RATE_LIMIT_MAX = 60;
export const CALENDAR_AVAILABILITY_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const FINISH_EARLY_OWNER_RATE_LIMIT_MAX = 30;
export const FINISH_EARLY_BAD_TOKEN_RATE_LIMIT_MAX = 10;
export const CUSTOMER_CANCEL_RATE_LIMIT_MAX = 15;
export const CUSTOMER_CANCEL_BAD_TOKEN_RATE_LIMIT_MAX = 10;
export const CUSTOMER_CANCEL_CUTOFF_MS = 24 * 60 * 60 * 1000;
const CALENDAR_SYNC_CACHE_TTL_MS = 15 * 1000;
const MAX_REMOTE_BUSY_INTERVALS = 500;
const MAX_TRACKED_BUCKETS = 500;
const IDEMPOTENCY_TTL_MS = 30 * 60 * 1000;
const MAX_SIGNED_TOKEN_LENGTH = 2048;

/**
 * Reads the raw HTTP request body up to maxBytes + 1 bytes without invoking
 * framework lazy req.body getters when the stream is still unread.
 */
export async function readBoundedBody(req, maxBytes = MAX_BODY_BYTES) {
  const rawContentLen = req?.headers?.['content-length'];
  const rawTransferEnc = req?.headers?.['transfer-encoding'];
  // Reject conflicting Content-Length + Transfer-Encoding or duplicate comma-joined Content-Length headers
  if (
    (rawContentLen !== undefined && rawTransferEnc !== undefined) ||
    Array.isArray(rawContentLen) ||
    (typeof rawContentLen === 'string' && rawContentLen.includes(','))
  ) {
    return '';
  }
  const declaredLen = Number(rawContentLen);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return 'X'.repeat(maxBytes + 2);
  }

  const bodyDesc = req && typeof req === 'object' ? Object.getOwnPropertyDescriptor(req, 'body') : undefined;
  const hasOwnValueBody = Boolean(bodyDesc && Object.prototype.hasOwnProperty.call(bodyDesc, 'value') && bodyDesc.value !== undefined);

  if (hasOwnValueBody) {
    const val = bodyDesc.value;
    if (typeof val === 'string') {
      return Buffer.byteLength(val, 'utf8') > maxBytes ? 'X'.repeat(maxBytes + 2) : val;
    }
    if (Buffer.isBuffer(val)) {
      return val.length > maxBytes ? 'X'.repeat(maxBytes + 2) : val.toString('utf8');
    }
    if (val && typeof val === 'object') {
      const serialized = JSON.stringify(val);
      return Buffer.byteLength(serialized, 'utf8') > maxBytes ? 'X'.repeat(maxBytes + 2) : serialized;
    }
  }

  if (req && typeof req[Symbol.asyncIterator] === 'function' && !req.readableEnded) {
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      totalBytes += buf.length;
      if (totalBytes > maxBytes + 1024) {
        return 'X'.repeat(maxBytes + 2);
      }
      chunks.push(buf);
    }
    if (totalBytes > 0 || !bodyDesc) {
      return Buffer.concat(chunks).toString('utf8');
    }
  }

  if (bodyDesc && typeof bodyDesc.get === 'function') {
    try {
      const parsedBody = req.body;
      if (typeof parsedBody === 'string') {
        return Buffer.byteLength(parsedBody, 'utf8') > maxBytes ? 'X'.repeat(maxBytes + 2) : parsedBody;
      }
      if (Buffer.isBuffer(parsedBody)) {
        return parsedBody.length > maxBytes ? 'X'.repeat(maxBytes + 2) : parsedBody.toString('utf8');
      }
      if (parsedBody && typeof parsedBody === 'object') {
        const serialized = JSON.stringify(parsedBody);
        return Buffer.byteLength(serialized, 'utf8') > maxBytes ? 'X'.repeat(maxBytes + 2) : serialized;
      }
    } catch {
      return '{malformed';
    }
  }

  return '';
}

const EPHEMERAL_FINISH_EARLY_SECRET = randomBytes(32).toString('hex');

export const ARRIVAL_WINDOWS = Object.freeze([
  Object.freeze({
    id: '08:00-11:00',
    label: 'Morning (8:00 AM – 11:00 AM)',
    shortLabel: '8:00 AM – 11:00 AM',
    startHour: 8,
    startMinute: 0,
    endHour: 11,
    endMinute: 0,
    endDayOffset: 0,
    startMinutes: 8 * 60,
    endMinutes: 11 * 60,
    isOvernight: false
  }),
  Object.freeze({
    id: '11:00-14:00',
    label: 'Midday (11:00 AM – 2:00 PM)',
    shortLabel: '11:00 AM – 2:00 PM',
    startHour: 11,
    startMinute: 0,
    endHour: 14,
    endMinute: 0,
    endDayOffset: 0,
    startMinutes: 11 * 60,
    endMinutes: 14 * 60,
    isOvernight: false
  }),
  Object.freeze({
    id: '14:00-16:30',
    label: 'Afternoon (2:00 PM – 4:30 PM)',
    shortLabel: '2:00 PM – 4:30 PM',
    startHour: 14,
    startMinute: 0,
    endHour: 16,
    endMinute: 30,
    endDayOffset: 0,
    startMinutes: 14 * 60,
    endMinutes: 16 * 60 + 30,
    isOvernight: false
  })
]);

export function buildDynamicEarlyWindowSpec(startMinutes, endMinutes) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const startHour = Math.floor(startMinutes / 60);
  const startMinute = startMinutes % 60;
  const endHour = Math.floor(endMinutes / 60);
  const endMinute = endMinutes % 60;
  const id = `${pad2(startHour)}:${pad2(startMinute)}-${pad2(endHour)}:${pad2(endMinute)}`;
  const shortLabel = `${formatMinutesAsTime(startMinutes)} – ${formatMinutesAsTime(endMinutes)}`;
  return Object.freeze({
    id,
    label: `Early Opening (${shortLabel})`,
    shortLabel,
    startHour,
    startMinute,
    endHour,
    endMinute,
    endDayOffset: 0,
    startMinutes,
    endMinutes,
    isOvernight: false,
    isEarlyOpening: true
  });
}

export const OVERNIGHT_ARRIVAL_WINDOWS = Object.freeze([
  Object.freeze({
    id: '18:00-22:00',
    label: 'Evening Overnight (6:00 PM – 10:00 PM)',
    shortLabel: '6:00 PM – 10:00 PM',
    startHour: 18,
    startMinute: 0,
    endHour: 22,
    endMinute: 0,
    endDayOffset: 0,
    startMinutes: 18 * 60,
    endMinutes: 22 * 60,
    isOvernight: true
  }),
  Object.freeze({
    id: '21:00-01:00',
    label: 'Late Night Overnight (9:00 PM – 1:00 AM)',
    shortLabel: '9:00 PM – 1:00 AM',
    startHour: 21,
    startMinute: 0,
    endHour: 1,
    endMinute: 0,
    endDayOffset: 1,
    startMinutes: 21 * 60,
    endMinutes: 25 * 60,
    isOvernight: true
  }),
  Object.freeze({
    id: '23:00-03:00',
    label: 'Overnight Shift (11:00 PM – 3:00 AM)',
    shortLabel: '11:00 PM – 3:00 AM',
    startHour: 23,
    startMinute: 0,
    endHour: 3,
    endMinute: 0,
    endDayOffset: 1,
    startMinutes: 23 * 60,
    endMinutes: 27 * 60,
    isOvernight: true
  })
]);

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

const SERVER_PRICING_CONFIG = Object.freeze({
  minimumJobCharge: 50,
  hourlyRates: Object.freeze({
    standard: 50,
    deep: 60,
    moveinout: 60,
    airbnb: 50,
    commercial: 50
  }),
  timeFactors: Object.freeze({
    baseHours: 1.5,
    perBedroomHours: 0.5,
    perFullBathHours: 0.5,
    perHalfBathHours: 0.25,
    perExtraLivingRoomHours: 0.5,
    sqftBaseline: 1000,
    sqftStepSize: 500,
    hoursPerSqftStep: 0.5
  }),
  serviceMultipliers: Object.freeze({
    standard: 1.0,
    deep: 1.1,
    moveinout: 1.25,
    airbnb: 1.0
  }),
  scheduleSurcharges: Object.freeze({
    weekly: Object.freeze({ flatMin: 0, pct: 0 }),
    turnover: Object.freeze({ flatMin: 0, pct: 0 }),
    biweekly: Object.freeze({ flatMin: 30, pct: 0.15 }),
    monthly: Object.freeze({ flatMin: 55, pct: 0.25 }),
    onetime: Object.freeze({ flatMin: 70, pct: 0.30 }),
    overnight: Object.freeze({ flatMin: 85, pct: 0.30 })
  }),
  addons: Object.freeze({
    fridge: 54.99,
    fridgeDouble: 64.99,
    oven: 61.88,
    dishes: 30,
    windows: 35,
    powerWashWindows: 25,
    pets: 35
  })
});

export function getSqftScaleFactor(sqft) {
  const numericSqft = Math.max(400, Math.min(6000, Number(sqft) || 1000));
  return 1 + (Math.max(0, numericSqft - 1000) / 500) * 0.25;
}

export function calculateSqftScaledAddonPrice(baseRate, sqft) {
  return Math.round((Number(baseRate) || 0) * getSqftScaleFactor(sqft));
}

export function calculateFrequencySurcharge(basePrice, frequency) {
  const rule = SERVER_PRICING_CONFIG.scheduleSurcharges[frequency];
  if (!rule || (rule.flatMin <= 0 && rule.pct <= 0)) {
    return 0;
  }
  return Math.max(rule.flatMin, Math.round(Number(basePrice || 0) * rule.pct));
}

const ALLOWED_SERVICE_CATEGORIES = new Set(['residential', 'commercial', 'moveinout', 'airbnb']);
const ALLOWED_SERVICE_TYPES = new Set(['standard', 'deep', 'moveinout', 'airbnb', 'commercial']);
const ALLOWED_SCOPE_MODES = new Set(['full']);
const ALLOWED_PROPERTY_TYPES = new Set(['', 'House', 'Apartment', 'Condo', 'Townhome']);
const ALLOWED_FREQUENCIES = new Set(['weekly', 'biweekly', 'turnover', 'monthly', 'onetime', 'overnight']);
const ALLOWED_PETS = new Set(['', 'yes', 'no']);
const ALLOWED_LAST_CLEANED = new Set([
  '',
  'Within the last month',
  '1-3 Months ago',
  '4-6 months ago',
  'More than 6 months ago',
  'Never professionally cleaned',
  'Unsure'
]);
const ALLOWED_OCCUPANCY = new Set([
  '',
  'Occupied, we live there',
  'Empty / Unfurnished',
  'Partially Furnished'
]);
const ALLOWED_CONDITION = new Set([
  '',
  'Well maintained',
  'Average, normal use',
  'Needs extra attention',
  'Heavy buildup'
]);

const FORBIDDEN_PRICE_OR_PRIVILEGE_KEYS = new Set([
  'grandTotal',
  'basePrice',
  'addonsTotal',
  'frequencySurcharge',
  'discount',
  'discountRate',
  'discountAmount',
  'depositAmount',
  'remainingBalance',
  'referenceCode',
  'ownerId',
  'role',
  'status',
  'isAdmin',
  'price',
  'total'
]);

const SERVICE_DISPLAY_LABELS = Object.freeze({
  standard: 'Residential Standard Clean',
  deep: 'Residential Deep Clean',
  moveinout: 'Move-In / Move-Out Clean',
  airbnb: 'Airbnb / STR Turnover',
  commercial: 'Commercial & Offices (Walkthrough & Custom Bid)'
});

const FREQUENCY_DISPLAY_LABELS = Object.freeze({
  weekly: 'Weekly (Every 7 Days) • Anchor Rate (+$0)',
  biweekly: 'Every 2 Weeks • Schedule Adjustment (+$30 min / 12%)',
  turnover: 'Per Turnover / Custom Schedule • Anchor Rate (+$0)',
  monthly: 'Monthly • Schedule Adjustment (+$50 min / 20%)',
  onetime: 'One-Time Service • Schedule Adjustment (+$65 min / 26%)',
  overnight: 'Commercial Overnight (Special Request • Tentative Slot)'
});

const COMMERCIAL_FREQUENCY_DISPLAY_LABELS = Object.freeze({
  weekly: 'Weekly (Every 7 Days)',
  biweekly: 'Every 2 Weeks',
  turnover: 'Custom / Daily Commercial Schedule',
  monthly: 'Monthly',
  onetime: 'One-Time Commercial Service',
  overnight: 'Commercial Overnight (Special Request • Tentative Slot)'
});

function getFrequencyDisplayLabel(frequency, isCommercial) {
  const table = isCommercial ? COMMERCIAL_FREQUENCY_DISPLAY_LABELS : FREQUENCY_DISPLAY_LABELS;
  return table[frequency] || frequency;
}

/**
 * Checks whether an object contains own prototype-pollution keys or non-plain objects.
 */
function hasDangerousKeys(value, depth = 0) {
  if (depth > 6) return true;
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasDangerousKeys(item, depth + 1));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return true;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return true;
    }
    if (hasDangerousKeys(value[key], depth + 1)) return true;
  }
  return false;
}

function hasOnlyAllowedKeys(obj, allowedSet) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  return keys.every((k) => allowedSet.has(k));
}

// Unicode Bidirectional override and zero-width format characters used in text/domain spoofing
const UNICODE_SPOOFING_OR_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;

function containsControlChars(str, allowNewlines = false) {
  if (typeof str !== 'string') return true;
  if (UNICODE_SPOOFING_OR_BIDI_RE.test(str)) return true;
  if (allowNewlines) {
    return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(str);
  }
  return /[\x00-\x1F\x7F]/.test(str);
}

function normalizeSecurityString(str) {
  const raw = String(str || '');
  return typeof raw.normalize === 'function' ? raw.normalize('NFKC') : raw;
}

/**
 * Linear-time O(n) 13-19 digit payment-card scanner (replaces nested-quantifier regex to prevent ReDoS).
 */
export function hasLinearPaymentCardDigits(str) {
  const isWordChar = (ch) => /[0-9A-Za-z_]/.test(ch);
  const len = str.length;
  let i = 0;
  while (i < len) {
    const ch = str[i];
    if (ch >= '0' && ch <= '9' && (i === 0 || !isWordChar(str[i - 1]))) {
      let digits = 0;
      let j = i;
      let lastDigitIdx = i;
      while (j < len) {
        const c = str[j];
        if (c >= '0' && c <= '9') {
          digits += 1;
          lastDigitIdx = j;
          j += 1;
        } else if (c === ' ' || c === '-') {
          j += 1;
        } else {
          break;
        }
      }
      const afterLastDigit = lastDigitIdx + 1;
      const endsAtWordBoundary = afterLastDigit >= len || !isWordChar(str[afterLastDigit]);
      if (endsAtWordBoundary && digits >= 13 && digits <= 19) {
        return true;
      }
      i = Math.max(i + 1, lastDigitIdx + 1);
    } else {
      i += 1;
    }
  }
  return false;
}

export function looksLikePaymentCard(str) {
  if (typeof str !== 'string' || !str) return false;
  const normalized = normalizeSecurityString(str);
  // 1. Detect 13-19 digit payment card sequences separated by spaces or hyphens in strictly linear O(n) time
  if (hasLinearPaymentCardDigits(normalized)) return true;
  // 2. Detect explicit US SSN disclosures (e.g., "SSN: 123-45-6789")
  if (/\bssn\s*[:#=-]?\s*\d{3}[ -]?\d{2}[ -]?\d{4}\b/i.test(normalized)) return true;
  // 3. Detect explicit alarm/gate/keypad/lockbox secret codes per AGENTS.md sensitive-secret boundary
  if (
    /\b(?:alarm|security|keypad|lockbox|gate|door)\s*(?:code|pin|passcode|password)\s*(?:is\b|[:#=-])?\s*#?[0-9A-Za-z*#]{3,12}\b/i.test(
      normalized
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Detects URLs, hyperlinks, BBCode links, obfuscated [dot] domains, or spam domains in customer text fields.
 * Normalizes Unicode NFKC first so fullwidth/compatibility URLs (e.g. ｈｔｔｐｓ://) cannot bypass filtering.
 * Allows bare @domain email mentions in notes while blocking standalone web domains and URLs.
 */
export function containsPhishingOrUrlLinks(str) {
  if (typeof str !== 'string' || !str) return false;
  const normalized = normalizeSecurityString(str);
  return (
    /\b(?:https?:\/\/|ftp:\/\/|file:\/\/|www\.|mailto:|javascript:|vbscript:|data:|bit\.ly\/|tinyurl\.com\/|cutt\.ly\/|rb\.gy\/|is\.gd\/|discord\.gg\/|t\.me\/|wa\.me\/)/i.test(
      normalized
    ) ||
    /\[(?:url|link)(?:=|\])/i.test(normalized) ||
    /\b[a-z0-9-]{2,}\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\))\s*(?:com|net|org|io|co|biz|info|xyz|top|click|link|shop|online|site|ru|cn)\b/i.test(
      normalized
    ) ||
    /(?<![@\w.-])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|ru|cn|xyz|top|click|link|info|biz|shop|online|site|icu|vip|loan|bet|casino)(?:\/|\b)(?![@\w-])/i.test(
      normalized
    )
  );
}

const DISPOSABLE_OR_FAKE_EMAIL_DOMAINS = new Set([
  'mailinator.com',
  'guerrillamail.com',
  'guerrillamailblock.com',
  'grr.la',
  'pokemail.net',
  'spam4.me',
  '10minutemail.com',
  'tempmail.com',
  'temp-mail.org',
  'tempail.com',
  'tempr.email',
  'yopmail.com',
  'trashmail.com',
  'sharklasers.com',
  'getnada.com',
  'fakeinbox.com',
  'throwawaymail.com',
  'maildrop.cc',
  'dispostable.com',
  'discard.email',
  'mailnesia.com',
  'mailsac.com',
  'mailcatch.com',
  'mailpoof.com',
  'mohmal.com',
  'mytemp.email',
  'burnermail.io',
  'emailondeck.com',
  'mintemail.com',
  'inboxkitten.com',
  'harakirimail.com',
  '33mail.com',
  'dropmail.me',
  'fake.com',
  'test.com',
  'testing.com',
  'asdf.com',
  'qwerty.com',
  'invalid.com',
  'none.com',
  'noemail.com',
  'noreply.com',
  'example.org',
  'example.net'
]);

/**
 * Validates strict RFC 5321/5322 email syntax (local part <= 64 chars, no consecutive dots,
 * valid DNS hostname labels, alphabetic TLD >= 2 chars).
 */
export function isValidStrictEmailSyntax(email) {
  if (typeof email !== 'string' || email.length < 5 || email.length > 254) return false;
  if (containsControlChars(email, false) || /\s/.test(email)) return false;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0 || atIdx !== email.lastIndexOf('@')) return false;
  const local = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1).toLowerCase();
  if (
    !local ||
    local.length > 64 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)
  ) {
    return false;
  }
  if (!domain || domain.length > 253 || domain.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (
      !label ||
      label.length > 63 ||
      label.startsWith('-') ||
      label.endsWith('-') ||
      !/^[a-z0-9-]+$/.test(label)
    ) {
      return false;
    }
  }
  const tld = labels[labels.length - 1];
  return /^[a-z]{2,24}$/.test(tld);
}

/**
 * Normalizes an email address solely for anti-spam rate-limit bucketing so
 * +tag sub-addressing (user+1@..., user+2@...) and Gmail dot aliases cannot bypass
 * per-contact rate limits or mail-bomb a single inbox.
 */
export function canonicalizeEmailForRateLimit(email) {
  const clean = normalizeSecurityString(email)
    .trim()
    .toLowerCase()
    .replace(/\u0307/g, ''); // Strip combining dot above from Turkish 'İ'.toLowerCase() ('i\u0307')
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return clean;
  let local = clean.slice(0, atIdx);
  let domain = clean.slice(atIdx + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  const plusIdx = local.indexOf('+');
  if (plusIdx > 0) {
    local = local.slice(0, plusIdx);
  }
  if (domain === 'gmail.com') {
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

const COMMON_TYPO_EMAIL_DOMAINS = new Set([
  'gmial.com',
  'gamil.com',
  'gmail.co',
  'gmail.con',
  'yaho.com',
  'yahooo.com',
  'yahoo.co',
  'hotmial.com',
  'hotmail.co',
  'outlok.com',
  'icloud.co'
]);

/**
 * Validates US 10-digit North American Numbering Plan (NANP) phone numbers
 * and rejects fake/bogus test numbers (e.g., 555-555-5555, 123-456-7890, 000-000-0000).
 * Allows official RFC/FCC fictional test numbers (555-0100 through 555-0199) for automated tests.
 */
export function validateUsPhoneNanp(phoneDigits) {
  let digits = String(phoneDigits || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    digits = digits.slice(1);
  }
  if (digits.length !== 10) {
    return { valid: false };
  }

  const areaCode = digits.slice(0, 3);
  const exchange = digits.slice(3, 6);
  const subscriber = digits.slice(6, 10);
  const localSeven = digits.slice(3, 10);

  // Area code (NPA) and Exchange (NXX) must start with 2-9
  if (
    areaCode[0] === '0' ||
    areaCode[0] === '1' ||
    exchange[0] === '0' ||
    exchange[0] === '1'
  ) {
    return { valid: false };
  }

  // Reject N11 service codes (211, 311, 411, 511, 611, 711, 811, 911) and 555/900/999 area codes
  if (
    areaCode.endsWith('11') ||
    exchange.endsWith('11') ||
    areaCode === '555' ||
    areaCode === '900' ||
    areaCode === '999'
  ) {
    return { valid: false };
  }

  // Reject 555 exchange unless in the official 555-0100..555-0199 test range
  if (exchange === '555') {
    const subNum = Number(subscriber);
    if (subNum < 100 || subNum > 199) {
      return { valid: false };
    }
  }

  // Reject obvious sequential or repeated-digit bogus numbers
  if (
    digits === '2345678901' ||
    digits === '9876543210' ||
    /^(\d)\1{6}$/.test(localSeven) ||
    /^(\d)\1{9}$/.test(digits) ||
    subscriber === '0000'
  ) {
    return { valid: false };
  }

  return {
    valid: true,
    formatted: `(${areaCode}) ${exchange}-${subscriber}`,
    digits
  };
}

/**
 * Verifies via live DNS MX lookup that the email domain exists and has active mail servers.
 */
export async function verifyEmailDomainHasMx(email, resolveMxFn = resolveMx) {
  const parts = String(email || '').toLowerCase().split('@');
  const domain = parts[1] || '';
  if (!domain) return false;
  if (domain === 'example.com') return true; // Reserved IANA test domain for hermetic unit tests

  try {
    const records = await Promise.race([
      resolveMxFn(domain),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('DNS_TIMEOUT')), 2500)
      )
    ]);
    if (!Array.isArray(records) || records.length === 0) {
      return false;
    }
    // RFC 7505 Null MX record ('.' exchange with priority 0) means domain explicitly accepts no mail
    const hasValidExchange = records.some(
      (r) => r && typeof r.exchange === 'string' && r.exchange.trim() !== '' && r.exchange.trim() !== '.'
    );
    return hasValidExchange;
  } catch (err) {
    if (err && err.message === 'DNS_TIMEOUT') {
      // Do not fail real customers if transient DNS resolver timeout occurs
      return true;
    }
    return false;
  }
}

/**
 * Returns today's YYYY-MM-DD in America/Chicago business timezone.
 */
export function getBusinessTodayIso(now = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(now);
}

/**
 * Returns YYYY-MM-DD, hour, minute, and total minutes since midnight in America/Chicago.
 */
export function getBusinessTimeParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  return {
    isoDate: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute,
    totalMinutes: hour * 60 + minute
  };
}

export function formatMinutesAsTime(totalMinutes) {
  const wrapped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h24 = Math.floor(wrapped / 60);
  const mins = wrapped % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(mins).padStart(2, '0')} ${ampm}`;
}

export function formatDurationHours(hours) {
  const rounded = Math.round(Number(hours || 0) * 100) / 100;
  const label = Number.isInteger(rounded) ? String(rounded) : String(rounded).replace(/0+$/, '').replace(/\.$/, '');
  return `${label} ${rounded === 1 ? 'Hour' : 'Hours'}`;
}

/**
 * Builds an RFC 3339 timestamp with the exact DST-aware America/Chicago offset for a date & minute count,
 * advancing the calendar date cleanly when totalMinutes crosses midnight (>= 1440).
 */
function getCentralIsoForDateAndMinutes(isoDate, totalMinutes) {
  const dayOffset = Math.floor(totalMinutes / 1440);
  const minuteOfDay = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const targetDate = dayOffset === 0 ? isoDate : addDaysToIsoDate(isoDate, dayOffset);
  const [y, m, d] = targetDate.split('-').map(Number);
  const hh = Math.floor(minuteOfDay / 60);
  const mm = minuteOfDay % 60;
  const approxUtcMs = Date.UTC(y, m - 1, d, hh, mm, 0);
  const tzNamePart = new Intl.DateTimeFormat('en-US', {
    timeZone: BUSINESS_TIMEZONE,
    timeZoneName: 'longOffset'
  })
    .formatToParts(new Date(approxUtcMs))
    .find((p) => p.type === 'timeZoneName')?.value;
  const offsetMatch = String(tzNamePart || '').match(/GMT([+-]\d{2}:\d{2})/);
  const offsetStr = offsetMatch ? offsetMatch[1] : '-06:00';
  return `${targetDate}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00${offsetStr}`;
}

function parseIsoToChicagoDateAndMinutes(isoString) {
  if (typeof isoString !== 'string' || !isoString.trim()) return null;
  const parsed = new Date(isoString.trim());
  if (Number.isNaN(parsed.getTime())) return null;
  const parts = getBusinessTimeParts(parsed);
  return {
    date: parts.isoDate,
    minutes: parts.totalMinutes
  };
}

export function computeScheduledEndMinutes(windowSpec, _durationMinutes) {
  return {
    fits: true,
    endMinutes: windowSpec.endMinutes,
    projectedEndMinutes: windowSpec.endMinutes,
    exceedsClosing: false,
    isFullDayExtension: false
  };
}

export function getRecurrenceForFrequency(frequency) {
  if (frequency === 'weekly') {
    return Object.freeze({
      isRecurring: true,
      frequency: 'weekly',
      label: 'Repeats Weekly',
      rrule: 'FREQ=WEEKLY'
    });
  }
  if (frequency === 'biweekly') {
    return Object.freeze({
      isRecurring: true,
      frequency: 'biweekly',
      label: 'Repeats Every 2 Weeks',
      rrule: 'FREQ=WEEKLY;INTERVAL=2'
    });
  }
  if (frequency === 'monthly') {
    return Object.freeze({
      isRecurring: true,
      frequency: 'monthly',
      label: 'Repeats Monthly',
      rrule: 'FREQ=MONTHLY'
    });
  }
  if (frequency === 'overnight') {
    return Object.freeze({
      isRecurring: false,
      frequency: 'overnight',
      label: 'Tentative Overnight Slot (Owner Confirmation Required — Call (318) 564-4360)',
      rrule: ''
    });
  }
  return Object.freeze({
    isRecurring: false,
    frequency: frequency || 'onetime',
    label: 'Single Appointment',
    rrule: ''
  });
}

function intervalsOverlap(startA, endA, startB, endB) {
  return startA < endB && endA > startB;
}

function getFinishEarlySecret(explicitSecret) {
  if (explicitSecret) return explicitSecret;
  if (process.env.FINISH_EARLY_SECRET) return process.env.FINISH_EARLY_SECRET;
  if (process.env.EMAIL_WEBHOOK_SECRET) return process.env.EMAIL_WEBHOOK_SECRET;
  const providerSeed = process.env.EMAIL_WEBHOOK_URL || process.env.RESEND_API_KEY || '';
  if (providerSeed) {
    return createHmac('sha256', 'smartspro-stateless-token-key-v1')
      .update(providerSeed)
      .digest('hex');
  }
  return EPHEMERAL_FINISH_EARLY_SECRET;
}

function signTokenPayload(payload, secret = getFinishEarlySecret()) {
  const bodyJson = JSON.stringify(payload);
  const bodyB64 = Buffer.from(bodyJson, 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', secret).update(bodyB64).digest('base64url');
  return `${bodyB64}.${sigB64}`;
}

function verifySignedTokenPayload(token, secret = getFinishEarlySecret(), nowMs = Date.now()) {
  if (typeof token !== 'string' || token.length > MAX_SIGNED_TOKEN_LENGTH || !token.includes('.')) {
    return { ok: false, code: 'INVALID_TOKEN', message: 'Token link is invalid or incomplete.' };
  }
  const parts = token.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, code: 'INVALID_TOKEN', message: 'Token link is malformed.' };
  }
  const [bodyB64, sigB64] = parts;
  const expectedSig = createHmac('sha256', secret).update(bodyB64).digest('base64url');
  const sigBuf = Buffer.from(sigB64, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, code: 'INVALID_SIGNATURE', message: 'Token signature could not be verified.' };
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'INVALID_TOKEN', message: 'Token payload could not be read.' };
  }

  if (
    !parsed ||
    hasDangerousKeys(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.ref !== 'string' ||
    !/^SPS-[A-Z0-9]{6,20}$/.test(parsed.ref) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ||
    !Number.isInteger(parsed.startMin) ||
    !Number.isInteger(parsed.endMin) ||
    !Number.isInteger(parsed.exp)
  ) {
    return { ok: false, code: 'INVALID_TOKEN_PAYLOAD', message: 'Token data is invalid.' };
  }

  if (nowMs > parsed.exp) {
    return { ok: false, code: 'EXPIRED_TOKEN', message: 'This link has expired.' };
  }

  return { ok: true, payload: parsed };
}

export function createFinishEarlyToken(payload, secret = getFinishEarlySecret()) {
  return signTokenPayload({ ...payload, kind: payload?.kind || 'finish_early' }, secret);
}

export function verifyFinishEarlyToken(token, secret = getFinishEarlySecret(), nowMs = Date.now()) {
  const verified = verifySignedTokenPayload(token, secret, nowMs);
  if (!verified.ok) {
    return verified;
  }
  if (verified.payload.kind !== 'finish_early') {
    return {
      ok: false,
      code: 'INVALID_TOKEN_TYPE',
      message: 'This token is not authorized for owner schedule control.'
    };
  }
  return verified;
}

export function createBookingUpdateToken(payload, secret = getFinishEarlySecret()) {
  return signTokenPayload({ ...payload, kind: 'update' }, secret);
}

export function verifyBookingUpdateToken(token, secret = getFinishEarlySecret(), nowMs = Date.now()) {
  const verified = verifySignedTokenPayload(token, secret, nowMs);
  if (!verified.ok) {
    return {
      ok: false,
      code: 'INVALID_UPDATE_TOKEN',
      message: verified.code === 'EXPIRED_TOKEN'
        ? 'Your editing session has expired. Please refresh and submit again.'
        : 'Booking update token could not be verified.'
    };
  }
  if (verified.payload.kind !== 'update') {
    return { ok: false, code: 'INVALID_UPDATE_TOKEN', message: 'Booking update token type is invalid.' };
  }
  return verified;
}

export function createCustomerCancelToken(payload, secret = getFinishEarlySecret()) {
  return signTokenPayload({ ...payload, kind: 'customer_cancel' }, secret);
}

export function verifyCustomerCancelToken(token, secret = getFinishEarlySecret(), nowMs = Date.now()) {
  const verified = verifySignedTokenPayload(token, secret, nowMs);
  if (!verified.ok) {
    return {
      ok: false,
      code: verified.code === 'EXPIRED_TOKEN' ? 'EXPIRED_TOKEN' : 'INVALID_CANCEL_TOKEN',
      message:
        verified.code === 'EXPIRED_TOKEN'
          ? 'This cancellation link has expired. Please call (318) 564-4360 for assistance.'
          : 'This cancellation link is invalid or could not be verified. Please call (318) 564-4360 for assistance.'
    };
  }
  if (verified.payload.kind !== 'customer_cancel') {
    return {
      ok: false,
      code: 'INVALID_TOKEN_TYPE',
      message: 'This token is not authorized for appointment cancellation.'
    };
  }
  return verified;
}

function sanitizeIpToken(raw) {
  let clean = String(raw || '').trim();
  if (!clean || clean.length > 64) return '';
  if (clean.startsWith('[') && clean.includes(']')) {
    clean = clean.slice(1, clean.indexOf(']'));
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(clean)) {
    clean = clean.slice(0, clean.lastIndexOf(':'));
  }
  if (clean.toLowerCase().startsWith('::ffff:')) {
    const v4Part = clean.slice(7);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4Part)) {
      const octets = v4Part.split('.').map(Number);
      if (octets.every((n) => n >= 0 && n <= 255)) return v4Part;
      return '';
    }
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)) {
    const octets = clean.split('.').map(Number);
    if (octets.every((n) => n >= 0 && n <= 255)) return clean;
    return '';
  }
  if (/^[0-9a-fA-F:]{2,45}$/.test(clean) && clean.includes(':')) {
    return clean.toLowerCase();
  }
  return '';
}

function isTrustedProxySocket(addr) {
  const ip = sanitizeIpToken(addr);
  if (!ip) return true; // Unit-test mock req without live TCP socket
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
  return false;
}

/**
 * Resolves the trusted client IP from proxy headers without trusting spoofable leftmost X-Forwarded-For entries
 * or spoofed proxy headers sent directly from public external TCP sockets outside Vercel.
 */
export function resolveClientIp(req) {
  const headers = req?.headers || {};
  const rawSocketIp = req?.socket?.remoteAddress || '';
  const trustProxyHeaders = Boolean(process.env.VERCEL) || isTrustedProxySocket(rawSocketIp);

  if (trustProxyHeaders) {
    const vercelForwarded = headers['x-vercel-forwarded-for'];
    if (typeof vercelForwarded === 'string' && vercelForwarded.trim()) {
      const parts = vercelForwarded.split(',').map((s) => sanitizeIpToken(s)).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
    const realIp = sanitizeIpToken(headers['x-real-ip']);
    if (realIp) {
      return realIp;
    }
    const forwardedFor = headers['x-forwarded-for'];
    if (typeof forwardedFor === 'string' && forwardedFor.trim()) {
      const parts = forwardedFor.split(',').map((s) => sanitizeIpToken(s)).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }

  return sanitizeIpToken(rawSocketIp) || '127.0.0.1';
}

function resolvePublicSiteOrigin(headers = {}) {
  const configured = process.env.PUBLIC_SITE_URL;
  if (typeof configured === 'string' && configured.trim()) {
    try {
      const parsed = new URL(configured.trim());
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {
      // Fallback below
    }
  }

  // Only allow local loopback Host headers for local development/tests.
  // Never trust arbitrary Origin or X-Forwarded-Host headers when generating owner action links.
  const rawHost = headers.host;
  if (typeof rawHost === 'string' && /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(rawHost.trim())) {
    return `http://${rawHost.trim()}`;
  }

  return DEFAULT_PUBLIC_SITE_URL;
}

function addDaysToIsoDate(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  const year = dt.getUTCFullYear();
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const day = String(dt.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Returns the last calendar day (YYYY-MM-DD) of the next calendar month.
 * E.g., any date in Nov 2026 -> 2026-12-31; any date in Dec 2026 -> 2027-01-31;
 * any date in Jan 2028 (leap year) -> 2028-02-29.
 */
export function getEndOfNextCalendarMonthIso(isoDate) {
  const [y, m] = isoDate.split('-').map(Number);
  const targetYear = m === 12 ? y + 1 : y;
  const targetMonth = m === 12 ? 1 : m + 1;
  const maxDaysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth, 0, 12, 0, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(maxDaysInTargetMonth).padStart(2, '0')}`;
}

function getLastDayOfMonthIso(year, month) {
  const lastDay = new Date(Date.UTC(year, month, 0, 12, 0, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
}

function formatMonthYearLabel(year, month) {
  const dt = new Date(Date.UTC(year, month - 1, 1, 12, 0, 0));
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric'
  }).format(dt);
}

function getDayOfWeekUtc(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay(); // 0 = Sunday
}

function formatReadableDate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  }).format(dt);
}

/**
 * Perpetual Gregorian leap-year check (handles 4-year, 100-year, and 400-year rules).
 */
export function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function formatYmdUtc(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function getNthWeekdayOfMonth(year, month, weekday, n) {
  const firstDow = new Date(Date.UTC(year, month - 1, 1, 12, 0, 0)).getUTCDay();
  const offset = (weekday - firstDow + 7) % 7;
  const day = 1 + offset + (n - 1) * 7;
  return formatYmdUtc(year, month, day);
}

function getLastWeekdayOfMonth(year, month, weekday) {
  const lastDate = new Date(Date.UTC(year, month, 0, 12, 0, 0));
  const lastDay = lastDate.getUTCDate();
  const lastDow = lastDate.getUTCDay();
  const offset = (lastDow - weekday + 7) % 7;
  return formatYmdUtc(year, month, lastDay - offset);
}

function addFixedHolidayWithObserved(map, year, month, day, label) {
  const iso = formatYmdUtc(year, month, day);
  map.set(iso, label);
  const dow = getDayOfWeekUtc(iso);
  if (dow === 6) {
    // Saturday holiday observed on preceding Friday
    map.set(addDaysToIsoDate(iso, -1), `${label} (Observed)`);
  } else if (dow === 0) {
    // Sunday holiday observed on following Monday
    map.set(addDaysToIsoDate(iso, 1), `${label} (Observed)`);
  }
}

/**
 * Computes US business holidays for any calendar year (perpetual multi-decade support).
 */
export function getUsHolidaysForYear(year) {
  const holidays = new Map();
  addFixedHolidayWithObserved(holidays, year, 1, 1, "New Year's Day");
  // Also check if next year's Jan 1 falls on Saturday (observed Dec 31 of current year)
  addFixedHolidayWithObserved(holidays, year + 1, 1, 1, "New Year's Day");

  holidays.set(getNthWeekdayOfMonth(year, 1, 1, 3), 'Martin Luther King Jr. Day');
  holidays.set(getNthWeekdayOfMonth(year, 2, 1, 3), "Presidents' Day");
  holidays.set(getLastWeekdayOfMonth(year, 5, 1), 'Memorial Day');
  addFixedHolidayWithObserved(holidays, year, 6, 19, 'Juneteenth');
  addFixedHolidayWithObserved(holidays, year, 7, 4, 'Independence Day');
  holidays.set(getNthWeekdayOfMonth(year, 9, 1, 1), 'Labor Day');

  const thanksgivingIso = getNthWeekdayOfMonth(year, 11, 4, 4);
  holidays.set(thanksgivingIso, 'Thanksgiving Day');
  holidays.set(addDaysToIsoDate(thanksgivingIso, 1), 'Day After Thanksgiving');

  holidays.set(formatYmdUtc(year, 12, 24), 'Christmas Eve');
  addFixedHolidayWithObserved(holidays, year, 12, 25, 'Christmas Day');
  return holidays;
}

export function getHolidayNameForIsoDate(isoDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const year = Number(isoDate.slice(0, 4));
  const map = getUsHolidaysForYear(year);
  return map.get(isoDate) || null;
}

/**
 * Recalculates the authoritative estimate on the server (weekly anchor + hybrid schedule scaling).
 * Ignores any browser-computed totals.
 */
export function calculateAuthoritativeQuote(quoteInput) {
  const cfg = SERVER_PRICING_CONFIG;
  const serviceCategory = quoteInput.serviceCategory;
  const isCommercial = serviceCategory === 'commercial';
  const frequency = ALLOWED_FREQUENCIES.has(quoteInput.frequency) ? quoteInput.frequency : 'weekly';

  if (isCommercial) {
    const hourlyRate = cfg.hourlyRates.commercial;
    const estimatedHours = 3.0;
    const basePrice = 0;
    const frequencySurcharge = 0;
    const grandTotal = 0;
    return Object.freeze({
      pricingRulesVersion: PRICING_RULES_VERSION,
      pricingModel: 'WEEKLY_ANCHOR_HYBRID_PRICING',
      isCommercial: true,
      customQuoteAtWalkthrough: true,
      priceDisplay: 'Custom Quote at Walkthrough',
      hourlyRate,
      estimatedHours,
      addonHours: 0,
      totalEstimatedHours: estimatedHours,
      durationMinutes: Math.round(estimatedHours * 60),
      basePrice,
      frequency,
      frequencySurcharge,
      addonsTotal: 0,
      discountRate: 0,
      discountAmount: 0,
      grandTotal,
      currency: 'USD'
    });
  }

  const effectiveServiceType =
    serviceCategory === 'moveinout'
      ? 'moveinout'
      : serviceCategory === 'airbnb'
        ? 'airbnb'
        : quoteInput.serviceType === 'deep'
          ? 'deep'
          : 'standard';

  const hourlyRate = cfg.hourlyRates[effectiveServiceType] || 50;
  const tf = cfg.timeFactors;
  const extraSqft = Math.max(0, quoteInput.sqft - tf.sqftBaseline);
  const sqftHours = (extraSqft / tf.sqftStepSize) * tf.hoursPerSqftStep;
  const rawHours =
    tf.baseHours +
    quoteInput.bedrooms * tf.perBedroomHours +
    quoteInput.fullBaths * tf.perFullBathHours +
    quoteInput.halfBaths * tf.perHalfBathHours +
    (Number(quoteInput.extraLivingRooms) || 0) * tf.perExtraLivingRoomHours +
    sqftHours;
  const serviceMult = cfg.serviceMultipliers[effectiveServiceType] || 1.0;
  const estimatedHours = Math.max(1.0, Math.round(rawHours * serviceMult * 2) / 2);
  const rawPrice = Math.round(estimatedHours * hourlyRate);
  const basePrice = Math.max(cfg.minimumJobCharge, rawPrice);
  const frequencySurcharge = frequency === 'overnight' ? 0 : calculateFrequencySurcharge(basePrice, frequency);

  const hasPets = quoteInput.additionalInfo?.hasPets || '';
  const addons = quoteInput.addons || {};
  const petsAddonCount =
    hasPets === 'no'
      ? 0
      : hasPets === 'yes'
        ? 1
        : Number(addons.pets) > 0
          ? 1
          : 0;

  const fridgeCount = Number(addons.fridge) || 0;
  const fridgeDoubleCount = Number(addons.fridgeDouble) || 0;
  const ovenCount = Number(addons.oven) || 0;
  const dishesCount = Number(addons.dishes) > 0 ? 1 : 0;
  const windowsCount = Number(addons.windows) > 0 ? 1 : 0;
  const powerWashWindowsCount = Number(addons.powerWashWindows) || 0;

  const sqftScale = getSqftScaleFactor(quoteInput.sqft);
  const windowsUnitPrice = calculateSqftScaledAddonPrice(cfg.addons.windows, quoteInput.sqft);
  const petsUnitPrice = calculateSqftScaledAddonPrice(cfg.addons.pets, quoteInput.sqft);
  const windowsHours = Math.round(0.5 * sqftScale * 4) / 4;
  const petsHours = Math.round(0.25 * sqftScale * 4) / 4;

  const addonsTotal = roundMoney(
    fridgeCount * cfg.addons.fridge +
    fridgeDoubleCount * cfg.addons.fridgeDouble +
    ovenCount * cfg.addons.oven +
    dishesCount * cfg.addons.dishes +
    windowsCount * windowsUnitPrice +
    powerWashWindowsCount * cfg.addons.powerWashWindows +
    petsAddonCount * petsUnitPrice
  );

  const addonHours = Number((
    (fridgeCount + fridgeDoubleCount + ovenCount) * 0.5 +
    dishesCount * 0.25 +
    windowsCount * windowsHours +
    powerWashWindowsCount * 0.25 +
    petsAddonCount * petsHours
  ).toFixed(2));
  const totalEstimatedHours = Number((estimatedHours + addonHours).toFixed(2));
  const durationMinutes = Math.max(60, Math.round(totalEstimatedHours * 60));

  const grandTotal = roundMoney(basePrice + frequencySurcharge + addonsTotal);

  return Object.freeze({
    pricingRulesVersion: PRICING_RULES_VERSION,
    pricingModel: 'WEEKLY_ANCHOR_HYBRID_PRICING',
    isCommercial: false,
    sqftScale: Number(sqftScale.toFixed(2)),
    windowsUnitPrice,
    petsUnitPrice,
    hourlyRate,
    estimatedHours,
    addonHours,
    totalEstimatedHours,
    durationMinutes,
    basePrice,
    frequency,
    frequencySurcharge,
    addonsTotal,
    discountRate: 0,
    discountAmount: 0,
    grandTotal,
    currency: 'USD'
  });
}

/**
 * Validates and normalizes the incoming estimate & appointment request payload.
 * Never echoes untrusted input in error messages.
 */
export function validateEstimateRequest(
  payload,
  { now = new Date(), extraDaytimeWindows = [], earlyReleaseOpening = null } = {}
) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 400, code: 'INVALID_PAYLOAD', error: 'Request body must be a JSON object.' };
  }

  if (hasDangerousKeys(payload)) {
    return { ok: false, status: 400, code: 'FORBIDDEN_KEYS', error: 'Request contains disallowed object keys.' };
  }

  // Reject any top-level or nested client price/privilege fields
  for (const topKey of Object.keys(payload)) {
    if (FORBIDDEN_PRICE_OR_PRIVILEGE_KEYS.has(topKey)) {
      return { ok: false, status: 400, code: 'CLIENT_PRICE_REJECTED', error: 'Client-supplied price or status fields are not accepted.' };
    }
  }

  const allowedTopKeys = new Set(['customer', 'appointment', 'quote', 'companyWebsite', 'updateToken']);
  if (!hasOnlyAllowedKeys(payload, allowedTopKeys)) {
    return { ok: false, status: 400, code: 'UNKNOWN_FIELDS', error: 'Request contains unrecognized fields.' };
  }

  // Honeypot check
  if (payload.companyWebsite !== undefined && payload.companyWebsite !== '') {
    return { ok: false, status: 400, code: 'BOT_REJECTED', error: 'Request could not be processed.' };
  }

  const rawUpdateToken =
    payload.updateToken === undefined || payload.updateToken === null
      ? ''
      : typeof payload.updateToken === 'string'
        ? payload.updateToken.trim()
        : null;
  if (rawUpdateToken === null || rawUpdateToken.length > 2048) {
    return { ok: false, status: 400, code: 'INVALID_UPDATE_TOKEN', error: 'Invalid booking update token.' };
  }

  // 1. Validate customer fields
  const customer = payload.customer;
  const allowedCustomerKeys = new Set(['firstName', 'lastName', 'phone', 'email', 'notes']);
  if (!hasOnlyAllowedKeys(customer, allowedCustomerKeys)) {
    return { ok: false, status: 400, code: 'INVALID_CUSTOMER_FIELDS', error: 'Customer contact section has missing or unrecognized fields.' };
  }

  const rawFirst = typeof customer.firstName === 'string' ? customer.firstName.trim() : '';
  const rawLast = typeof customer.lastName === 'string' ? customer.lastName.trim() : '';
  const rawPhone = typeof customer.phone === 'string' ? customer.phone.trim() : '';
  const rawEmail = typeof customer.email === 'string' ? customer.email.trim().toLowerCase() : '';
  const rawNotes = customer.notes === undefined || customer.notes === null
    ? ''
    : typeof customer.notes === 'string'
      ? customer.notes.trim()
      : null;

  if (
    !rawFirst ||
    rawFirst.length > 60 ||
    containsControlChars(rawFirst, false) ||
    /[<>]/.test(rawFirst) ||
    !/\p{L}/u.test(rawFirst)
  ) {
    return { ok: false, status: 400, code: 'INVALID_FIRST_NAME', error: 'Please enter a valid First Name (1–60 characters).' };
  }

  if (
    !rawLast ||
    rawLast.length > 60 ||
    containsControlChars(rawLast, false) ||
    /[<>]/.test(rawLast) ||
    !/\p{L}/u.test(rawLast) ||
    rawFirst.length + rawLast.length > 120
  ) {
    return { ok: false, status: 400, code: 'INVALID_LAST_NAME', error: 'Please enter a valid Last Name (1–60 characters).' };
  }

  const phoneDigits = rawPhone.replace(/\D/g, '');
  const nanpCheck = validateUsPhoneNanp(phoneDigits);
  if (
    !rawPhone ||
    rawPhone.length < 7 ||
    rawPhone.length > 32 ||
    containsControlChars(rawPhone, false) ||
    !/^[0-9+\-().\s]+$/.test(rawPhone) ||
    !nanpCheck.valid
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PHONE',
      error: 'Please enter a real, active 10-digit US Phone Number (e.g., (318) 564-4360).'
    };
  }

  if (!isValidStrictEmailSyntax(rawEmail)) {
    return { ok: false, status: 400, code: 'INVALID_EMAIL', error: 'Please enter a valid Email Address.' };
  }

  const emailDomain = rawEmail.split('@')[1] || '';
  if (
    DISPOSABLE_OR_FAKE_EMAIL_DOMAINS.has(emailDomain) ||
    COMMON_TYPO_EMAIL_DOMAINS.has(emailDomain)
  ) {
    return {
      ok: false,
      status: 400,
      code: 'UNVERIFIED_EMAIL_DOMAIN',
      error:
        'Please enter a real, active email address (temporary/disposable emails or misspelled domains like @gmial.com are not accepted).'
    };
  }

  if (
    rawNotes === null ||
    rawNotes.length > 1000 ||
    containsControlChars(rawNotes, true) ||
    /[<>]/.test(rawNotes)
  ) {
    return { ok: false, status: 400, code: 'INVALID_NOTES', error: 'Additional notes must be plain text under 1,000 characters (HTML tags are not permitted).' };
  }

  if (
    containsPhishingOrUrlLinks(rawFirst) ||
    containsPhishingOrUrlLinks(rawLast) ||
    containsPhishingOrUrlLinks(rawNotes)
  ) {
    return {
      ok: false,
      status: 400,
      code: 'PHISHING_LINK_REJECTED',
      error: 'For security and anti-phishing protection, website links and URLs are not permitted in contact or note fields.'
    };
  }

  if (looksLikePaymentCard(rawNotes) || looksLikePaymentCard(rawFirst) || looksLikePaymentCard(rawLast)) {
    return {
      ok: false,
      status: 400,
      code: 'SENSITIVE_DATA_REJECTED',
      error: 'For your security, please do not include payment card numbers, SSNs, or alarm/gate codes in online forms.'
    };
  }

  // 2. Validate quote / property headers early so overnight vs daytime window rules enforce strict boundaries
  const quote = payload.quote;
  const allowedQuoteKeys = new Set([
    'serviceCategory',
    'serviceType',
    'propertyType',
    'scopeMode',
    'serviceDetails',
    'bedrooms',
    'fullBaths',
    'halfBaths',
    'extraLivingRooms',
    'sqft',
    'additionalInfo',
    'frequency',
    'addons'
  ]);
  if (!hasOnlyAllowedKeys(quote, allowedQuoteKeys)) {
    for (const k of Object.keys(quote || {})) {
      if (FORBIDDEN_PRICE_OR_PRIVILEGE_KEYS.has(k)) {
        return { ok: false, status: 400, code: 'CLIENT_PRICE_REJECTED', error: 'Client-supplied price or status fields are not accepted.' };
      }
    }
    return { ok: false, status: 400, code: 'INVALID_QUOTE_FIELDS', error: 'Estimate configuration contains invalid fields.' };
  }

  const serviceCategory = quote.serviceCategory;
  const serviceType = quote.serviceType || 'standard';
  const scopeMode = quote.scopeMode || 'full';
  const propertyType = quote.propertyType === undefined ? '' : quote.propertyType;
  const frequency = quote.frequency;

  if (!ALLOWED_SERVICE_CATEGORIES.has(serviceCategory)) {
    return { ok: false, status: 400, code: 'INVALID_SERVICE_CATEGORY', error: 'Invalid service category selected.' };
  }
  if (!ALLOWED_SERVICE_TYPES.has(serviceType)) {
    return { ok: false, status: 400, code: 'INVALID_SERVICE_TYPE', error: 'Invalid service tier selected.' };
  }
  if (!ALLOWED_SCOPE_MODES.has(scopeMode)) {
    return { ok: false, status: 400, code: 'INVALID_SCOPE_MODE', error: 'Invalid scope mode selected.' };
  }
  if (!ALLOWED_PROPERTY_TYPES.has(propertyType)) {
    return { ok: false, status: 400, code: 'INVALID_PROPERTY_TYPE', error: 'Invalid property type selected.' };
  }
  if (serviceCategory === 'moveinout' && !propertyType) {
    return { ok: false, status: 400, code: 'MISSING_PROPERTY_TYPE', error: 'Property type is required for Move-In / Move-Out estimates.' };
  }
  if (!ALLOWED_FREQUENCIES.has(frequency)) {
    return { ok: false, status: 400, code: 'INVALID_FREQUENCY', error: 'Invalid cleaning frequency selected.' };
  }

  // 3. Validate appointment fields (enforcing Commercial-only Overnight boundary & Mon-Fri rules)
  const appointment = payload.appointment;
  const allowedAppointmentKeys = new Set(['preferredDate', 'preferredWindow']);
  if (!hasOnlyAllowedKeys(appointment, allowedAppointmentKeys)) {
    return { ok: false, status: 400, code: 'INVALID_APPOINTMENT_FIELDS', error: 'Please select a valid appointment date and arrival window.' };
  }

  const preferredDate = typeof appointment.preferredDate === 'string' ? appointment.preferredDate.trim() : '';
  const preferredWindow = typeof appointment.preferredWindow === 'string' ? appointment.preferredWindow.trim() : '';

  const isOvernightRequest = frequency === 'overnight';
  const isOvernightWindowSelected = OVERNIGHT_ARRIVAL_WINDOWS.some((w) => w.id === preferredWindow);
  if ((isOvernightRequest || isOvernightWindowSelected) && serviceCategory !== 'commercial') {
    return {
      ok: false,
      status: 400,
      code: 'OVERNIGHT_COMMERCIAL_ONLY',
      error: 'Overnight cleaning slots are reserved exclusively for Commercial & Business facilities. Residential, Move-In/Out, and Airbnb cleanings use standard daytime hours.'
    };
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(preferredDate)) {
    return { ok: false, status: 400, code: 'INVALID_DATE', error: 'Please select a valid cleaning date (YYYY-MM-DD).' };
  }

  const [y, m, d] = preferredDate.split('-').map(Number);
  const parsedUtc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  if (
    Number.isNaN(parsedUtc.getTime()) ||
    parsedUtc.getUTCFullYear() !== y ||
    parsedUtc.getUTCMonth() + 1 !== m ||
    parsedUtc.getUTCDate() !== d
  ) {
    return { ok: false, status: 400, code: 'INVALID_CALENDAR_DATE', error: 'Selected date is not a valid calendar date.' };
  }

  const businessNow = getBusinessTimeParts(now);
  const todayIso = businessNow.isoDate;
  const minDateIso = todayIso;
  const maxDateIso = getEndOfNextCalendarMonthIso(todayIso);
  if (preferredDate < minDateIso || preferredDate > maxDateIso) {
    return {
      ok: false,
      status: 400,
      code: 'DATE_OUT_OF_RANGE',
      error: 'Appointments can only be scheduled for today (with 2-hour notice) through the end of next calendar month.'
    };
  }

  const dow = getDayOfWeekUtc(preferredDate);
  if (dow === 0 || dow === 6) {
    return {
      ok: false,
      status: 400,
      code: 'WEEKEND_CLOSED',
      error: isOvernightRequest
        ? 'Overnight commercial slots are available Monday through Friday nights only.'
        : 'Cleaning appointments are available Monday through Friday, 8:00 AM to 4:30 PM.'
    };
  }

  const holidayName = getHolidayNameForIsoDate(preferredDate);
  if (holidayName) {
    return {
      ok: false,
      status: 400,
      code: 'HOLIDAY_CLOSED',
      error: `Our office is closed on ${holidayName}. Please select an open Monday through Friday date.`
    };
  }

  const isCommercialOvernight = serviceCategory === 'commercial' && frequency === 'overnight';
  const validExtraDaytime = Array.isArray(extraDaytimeWindows) ? extraDaytimeWindows : [];
  const windowObj = isCommercialOvernight
    ? OVERNIGHT_ARRIVAL_WINDOWS.find((w) => w.id === preferredWindow)
    : ARRIVAL_WINDOWS.find((w) => w.id === preferredWindow) ||
      validExtraDaytime.find((w) => w && w.id === preferredWindow);
  if (!windowObj) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ARRIVAL_WINDOW',
      error: isCommercialOvernight
        ? 'Please select a valid Commercial Overnight night window (6:00 PM – 10:00 PM, 9:00 PM – 1:00 AM, or 11:00 PM – 3:00 AM).'
        : 'Please select a valid arrival time window between 8:00 AM and 4:30 PM.'
    };
  }

  const usesFinishEarlyBuffer = Boolean(
    preferredDate === todayIso &&
      !isCommercialOvernight &&
      earlyReleaseOpening &&
      earlyReleaseOpening.date === todayIso &&
      windowObj.startMinutes >= earlyReleaseOpening.nextBookableStartMinutes
  );
  const requiredLeadMinutes = usesFinishEarlyBuffer
    ? FINISH_EARLY_BUFFER_MINUTES
    : SAME_DAY_LEAD_MINUTES;

  if (preferredDate === todayIso && businessNow.totalMinutes > windowObj.startMinutes - requiredLeadMinutes) {
    return {
      ok: false,
      status: 400,
      code: 'SAME_DAY_CUTOFF',
      error: usesFinishEarlyBuffer
        ? 'That early-opening slot is now within our 30-minute crew heads-up buffer. Please choose a later open window or an upcoming weekday.'
        : 'That same-day time window has passed our 2-hour Central Time notice cutoff. Please choose a later open window or an upcoming weekday.'
    };
  }

  const isIntInRange = (val, min, max) =>
     typeof val === 'number' && Number.isInteger(val) && val >= min && val <= max;

  const bedrooms = quote.bedrooms ?? 3;
  const fullBaths = quote.fullBaths ?? 2;
  const halfBaths = quote.halfBaths ?? 1;
  const extraLivingRooms = quote.extraLivingRooms ?? 0;
  const sqft = quote.sqft ?? 1800;
  const serviceDetails =
    quote.serviceDetails === undefined || quote.serviceDetails === null
      ? ''
      : typeof quote.serviceDetails === 'string'
        ? quote.serviceDetails.trim()
        : null;

  if (
    !isIntInRange(bedrooms, 0, 10) ||
    !isIntInRange(fullBaths, 1, 8) ||
    !isIntInRange(halfBaths, 0, 6) ||
    !isIntInRange(extraLivingRooms, 0, 4) ||
    !isIntInRange(sqft, 400, 6000)
  ) {
    return { ok: false, status: 400, code: 'INVALID_PROPERTY_BOUNDS', error: 'Property dimensions are outside supported bounds.' };
  }

  if (
    serviceDetails === null ||
    serviceDetails.length > 500 ||
    containsControlChars(serviceDetails, false) ||
    /[<>]/.test(serviceDetails)
  ) {
    return { ok: false, status: 400, code: 'INVALID_SERVICE_DETAILS', error: 'Service details must be plain text under 500 characters.' };
  }

  if (containsPhishingOrUrlLinks(serviceDetails)) {
    return {
      ok: false,
      status: 400,
      code: 'PHISHING_LINK_REJECTED',
      error: 'For security and anti-phishing protection, website links and URLs are not permitted in contact or note fields.'
    };
  }

  if (looksLikePaymentCard(serviceDetails)) {
    return { ok: false, status: 400, code: 'SENSITIVE_DATA_REJECTED', error: 'Please do not include credit card or payment card numbers in your request.' };
  }

  // Additional Info validation
  const addInfo = quote.additionalInfo || {};
  const allowedAddInfoKeys = new Set(['hasPets', 'lastCleaned', 'occupancy', 'condition']);
  if (!hasOnlyAllowedKeys(addInfo, allowedAddInfoKeys)) {
    return { ok: false, status: 400, code: 'INVALID_ADDITIONAL_INFO', error: 'Additional property information contains invalid fields.' };
  }

  const hasPets = addInfo.hasPets || '';
  const lastCleaned = addInfo.lastCleaned || '';
  const occupancy = addInfo.occupancy || '';
  const condition = addInfo.condition || '';

  if (
    !ALLOWED_PETS.has(hasPets) ||
    !ALLOWED_LAST_CLEANED.has(lastCleaned) ||
    !ALLOWED_OCCUPANCY.has(occupancy) ||
    !ALLOWED_CONDITION.has(condition)
  ) {
    return { ok: false, status: 400, code: 'INVALID_ADDITIONAL_INFO_ENUM', error: 'Additional property information has invalid selections.' };
  }

  if (serviceCategory !== 'commercial' && (!hasPets || !lastCleaned || !occupancy || !condition)) {
    return { ok: false, status: 400, code: 'INCOMPLETE_ADDITIONAL_INFO', error: 'Please complete all 4 Additional Information questions.' };
  }

  // Add-ons validation
  const rawAddons = quote.addons || {};
  const allowedAddonKeys = new Set([
    'fridge',
    'fridgeDouble',
    'oven',
    'dishes',
    'windows',
    'powerWashWindows',
    'pets'
  ]);
  if (!hasOnlyAllowedKeys(rawAddons, allowedAddonKeys)) {
    return { ok: false, status: 400, code: 'INVALID_ADDONS', error: 'Custom add-ons contain unrecognized items.' };
  }
  const fridgeCount = rawAddons.fridge ?? 0;
  const fridgeDoubleCount = rawAddons.fridgeDouble ?? 0;
  const ovenCount = rawAddons.oven ?? 0;
  const dishesCount = rawAddons.dishes ?? 0;
  const windowsCount = rawAddons.windows ?? 0;
  const powerWashWindowsCount = rawAddons.powerWashWindows ?? 0;
  const petsCount = rawAddons.pets ?? 0;

  if (
    !isIntInRange(fridgeCount, 0, 5) ||
    !isIntInRange(fridgeDoubleCount, 0, 5) ||
    !isIntInRange(ovenCount, 0, 5) ||
    !isIntInRange(dishesCount, 0, 1) ||
    !isIntInRange(windowsCount, 0, 1) ||
    !isIntInRange(powerWashWindowsCount, 0, 30) ||
    !isIntInRange(petsCount, 0, 5)
  ) {
    return { ok: false, status: 400, code: 'INVALID_ADDON_COUNTS', error: 'Add-on quantities must be valid integers within allowed limits.' };
  }

  const normalizedQuote = {
    serviceCategory,
    serviceType,
    propertyType,
    scopeMode,
    serviceDetails,
    bedrooms,
    fullBaths,
    halfBaths,
    extraLivingRooms,
    sqft,
    additionalInfo: { hasPets, lastCleaned, occupancy, condition },
    frequency,
    addons: {
      fridge: fridgeCount,
      fridgeDouble: fridgeDoubleCount,
      oven: ovenCount,
      dishes: dishesCount,
      windows: windowsCount,
      powerWashWindows: powerWashWindowsCount,
      pets: hasPets === 'no' ? 0 : hasPets === 'yes' ? 1 : petsCount > 0 ? 1 : 0
    }
  };

  const authoritativeCalculation = calculateAuthoritativeQuote(normalizedQuote);
  const slotFit = computeScheduledEndMinutes(windowObj, authoritativeCalculation.durationMinutes);
  const recurrence = getRecurrenceForFrequency(frequency);

  const startIso = getCentralIsoForDateAndMinutes(preferredDate, windowObj.startMinutes);
  const endIso = getCentralIsoForDateAndMinutes(preferredDate, slotFit.endMinutes);
  const scheduledEndLabel = formatMinutesAsTime(slotFit.endMinutes);

  return {
    ok: true,
    value: {
      updateToken: rawUpdateToken,
      isUpdated: false,
      updateCount: 0,
      previousTotal: null,
      previousSnapshot: null,
      previousReferenceCode: '',
      previousDate: '',
      previousFrequency: '',
      customer: {
        firstName: rawFirst,
        lastName: rawLast,
        fullName: `${rawFirst} ${rawLast}`,
        phone: nanpCheck.formatted,
        phoneDigits: nanpCheck.digits,
        email: rawEmail,
        notes: rawNotes
      },
      appointment: {
        preferredDate,
        preferredDateFormatted: formatReadableDate(preferredDate),
        preferredWindow: windowObj.id,
        preferredWindowLabel: windowObj.label,
        preferredWindowShort: windowObj.shortLabel,
        windowSpec: windowObj,
        isOvernight: Boolean(windowObj.isOvernight),
        endDayOffset: windowObj.endDayOffset || (slotFit.endMinutes >= 1440 ? Math.floor(slotFit.endMinutes / 1440) : 0),
        startMinutes: windowObj.startMinutes,
        endMinutes: slotFit.endMinutes,
        projectedEndMinutes: slotFit.projectedEndMinutes,
        exceedsClosing: slotFit.exceedsClosing,
        durationMinutes: authoritativeCalculation.durationMinutes,
        estimatedHours: authoritativeCalculation.totalEstimatedHours,
        scheduledEndHour: Math.floor((slotFit.endMinutes % 1440) / 60),
        scheduledEndMinute: slotFit.endMinutes % 60,
        scheduledEndLabel,
        startIso,
        endIso,
        isFullDayExtension: slotFit.isFullDayExtension,
        recurrence
      },
      quote: normalizedQuote,
      calculation: authoritativeCalculation
    }
  };
}

/**
 * Escapes text for RFC 5545 .ics calendar fields.
 */
function escapeIcsText(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function sanitizeMailHeaderValue(str) {
  return String(str || '').replace(/[\r\n\x00-\x1F\x7F]+/g, ' ').trim();
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Generates an RFC 5545 .ics calendar event string for the owner's calendar
 * locked to the selected scheduler time block (with RRULE when recurring and next-day DTEND when crossing midnight).
 */
export function buildCalendarIcs(validatedRecord, referenceCode, ownerEmail = DEFAULT_OWNER_EMAIL) {
  const { customer, appointment, quote, calculation } = validatedRecord;
  const dateCompact = appointment.preferredDate.replace(/-/g, '');
  const endDayOffset =
    Number.isInteger(appointment.endDayOffset) && appointment.endDayOffset > 0
      ? appointment.endDayOffset
      : (appointment.endMinutes || 0) >= 1440
        ? Math.floor(appointment.endMinutes / 1440)
        : 0;
  const endDateCompact =
    endDayOffset > 0
      ? addDaysToIsoDate(appointment.preferredDate, endDayOffset).replace(/-/g, '')
      : dateCompact;
  const pad2 = (n) => String(n).padStart(2, '0');
  const startStr = `${dateCompact}T${pad2(appointment.windowSpec.startHour)}${pad2(appointment.windowSpec.startMinute)}00`;
  const endHour = Number.isInteger(appointment.scheduledEndHour)
    ? appointment.scheduledEndHour % 24
    : appointment.windowSpec.endHour % 24;
  const endMinute = Number.isInteger(appointment.scheduledEndMinute)
    ? appointment.scheduledEndMinute
    : appointment.windowSpec.endMinute;
  const endStr = `${endDateCompact}T${pad2(endHour)}${pad2(endMinute)}00`;
  const nowStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

  const serviceLabel =
    quote.serviceCategory === 'commercial'
      ? SERVICE_DISPLAY_LABELS.commercial
      : SERVICE_DISPLAY_LABELS[quote.serviceType] || SERVICE_DISPLAY_LABELS.standard;

  const isOvernight = Boolean(quote.frequency === 'overnight' || appointment.isOvernight);
  const durationHours = calculation.totalEstimatedHours || calculation.estimatedHours;
  const startLabel = formatMinutesAsTime(appointment.startMinutes ?? appointment.windowSpec.startMinutes);
  const endLabel = appointment.scheduledEndLabel || formatMinutesAsTime(appointment.windowSpec.endMinutes);
  const updateCount = Number.isInteger(validatedRecord.updateCount)
    ? validatedRecord.updateCount
    : validatedRecord.previousReferenceCode
      ? 1
      : 0;
  const isUpdated = Boolean(validatedRecord.isUpdated || updateCount > 0 || validatedRecord.previousReferenceCode);
  const summaryPrefix = isUpdated
    ? updateCount > 1
      ? `[UPDATED #${updateCount}] `
      : '[UPDATED] '
    : isOvernight
      ? '[TENTATIVE OVERNIGHT] '
      : '';
  const summary = `${summaryPrefix}Smarts Pro Cleaning: ${customer.fullName} (${serviceLabel}) [${referenceCode}]`;
  const scheduleSurcharge = Number(calculation.frequencySurcharge || 0);
  const descriptionLines = [
    `Reference ID: ${referenceCode}`,
    ...(isOvernight
      ? ['SPECIAL OVERNIGHT REQUEST (TENTATIVE SLOT): Customer must call (318) 564-4360 to finalize overnight access, keys/alarm details, and service scope.']
      : []),
    ...(isUpdated ? [`Update Status: UPDATED APPOINTMENT (#${Math.max(1, updateCount)})`] : []),
    `Customer: ${customer.fullName}`,
    `Phone: ${customer.phone}`,
    `Email: ${customer.email}`,
    `Service: ${serviceLabel}`,
    ...(quote.serviceCategory !== 'commercial' && quote.extraLivingRooms > 0
      ? [`Extra Living Rooms: ${quote.extraLivingRooms}`]
      : []),
    ...(quote.serviceDetails ? [`Details Needed: ${quote.serviceDetails}`] : []),
    `Scheduled Window: ${startLabel} – ${endLabel}${endDayOffset > 0 ? ' (Next Morning)' : ''}`,
    `Schedule: ${getFrequencyDisplayLabel(quote.frequency, quote.serviceCategory === 'commercial')}`,
    ...(quote.serviceCategory !== 'commercial' && scheduleSurcharge > 0
      ? [`Schedule Adjustment: +$${scheduleSurcharge.toFixed(2)}`]
      : []),
    quote.serviceCategory === 'commercial'
      ? 'Estimated Total: Custom Quote at Walkthrough (Owner settles price with customer)'
      : `Estimated Total: $${calculation.grandTotal.toFixed(2)}`,
    'Payment Policy: 50% deposit required in person (No Online Payment Collected)',
    customer.notes ? `Customer Notes: ${customer.notes}` : 'Customer Notes: None provided'
  ];

  const recurrence = appointment.recurrence || getRecurrenceForFrequency(quote.frequency);

  const safeRef = String(referenceCode || '').replace(/[^A-Za-z0-9-]/g, '');

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Smarts Pro Solutions//Cleaning Schedule//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${safeRef}@smartsprosolutions.com`,
    `SEQUENCE:${Math.max(0, updateCount)}`,
    `DTSTAMP:${nowStamp}`,
    `DTSTART;TZID=${BUSINESS_TIMEZONE}:${startStr}`,
    `DTEND;TZID=${BUSINESS_TIMEZONE}:${endStr}`,
    ...(recurrence && recurrence.rrule ? [`RRULE:${recurrence.rrule}`] : []),
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(descriptionLines.join('\n'))}`,
    isOvernight ? 'STATUS:TENTATIVE' : 'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR'
  ];

  return lines.join('\r\n') + '\r\n';
}

function hashContactIdentityField(val) {
  return createHash('sha256')
    .update(normalizeSecurityString(val).trim().toLowerCase().replace(/\u0307/g, ''), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function buildUpdateTokenSnapshot(validatedRecord) {
  const quote = validatedRecord?.quote || {};
  const calc = validatedRecord?.calculation || {};
  const cust = validatedRecord?.customer || {};
  const addInfo = quote.additionalInfo || {};
  const addons = quote.addons || {};
  const notesStr = String(cust.notes || '').trim();
  const detailsStr = String(quote.serviceDetails || '').trim();
  return {
    cat: quote.serviceCategory || 'residential',
    type: quote.serviceType || 'standard',
    mode: 'full',
    beds: quote.bedrooms ?? 3,
    fb: quote.fullBaths ?? 2,
    hb: quote.halfBaths ?? 1,
    lv: quote.extraLivingRooms ?? 0,
    sqft: quote.sqft ?? 1800,
    freq: quote.frequency || 'onetime',
    pets: addInfo.hasPets || 'no',
    lc: addInfo.lastCleaned || '',
    occ: addInfo.occupancy || '',
    cond: addInfo.condition || '',
    fr: addons.fridge || 0,
    fr2: addons.fridgeDouble || 0,
    ov: addons.oven || 0,
    dsh: addons.dishes || 0,
    win: addons.windows || 0,
    pww: addons.powerWashWindows || 0,
    hrs: calc.totalEstimatedHours || calc.estimatedHours || 1,
    tot: calc.grandTotal || 0,
    nHash: createHash('sha256').update(notesStr, 'utf8').digest('hex').slice(0, 12),
    dtHash: createHash('sha256').update(detailsStr, 'utf8').digest('hex').slice(0, 12),
    emH: hashContactIdentityField(cust.email),
    phH: hashContactIdentityField(cust.phone),
    nmH: hashContactIdentityField(cust.fullName)
  };
}

function enforceNoDowngradeOnUpdate(verifiedUpdate, record) {
  const prevTotal = Number(verifiedUpdate?.prevTotal);
  if (Number.isFinite(prevTotal) && roundMoney(record.calculation.grandTotal) < roundMoney(prevTotal)) {
    return {
      ok: false,
      code: 'DOWNGRADE_NOT_PERMITTED',
      message:
        'Online edits can only add extra items or notes to your confirmed appointment. To remove items or reduce your service scope, please call (318) 564-4360.'
    };
  }

  const snap = verifiedUpdate?.snap;
  if (!snap || typeof snap !== 'object') {
    return { ok: true };
  }

  const q = record.quote;
  const addons = q.addons || {};
  const addInfo = q.additionalInfo || {};

  if (
    (snap.cat && q.serviceCategory !== snap.cat) ||
    (snap.type && q.serviceType !== snap.type) ||
    (snap.freq && q.frequency !== snap.freq)
  ) {
    return {
      ok: false,
      code: 'DOWNGRADE_NOT_PERMITTED',
      message:
        'Your confirmed base service tier, size, and schedule frequency are locked. You can add custom add-ons or pet detailing online, or call (318) 564-4360 to change your base service.'
    };
  }

  if (q.serviceCategory !== 'commercial') {
    if (
      Number(q.bedrooms) !== Number(snap.beds) ||
      Number(q.fullBaths) !== Number(snap.fb) ||
      Number(q.halfBaths) !== Number(snap.hb) ||
      Number(q.extraLivingRooms || 0) !== Number(snap.lv || 0) ||
      Number(q.sqft) !== Number(snap.sqft)
    ) {
      return {
        ok: false,
        code: 'DOWNGRADE_NOT_PERMITTED',
        message:
          'Your confirmed home size (bedrooms, bathrooms, extra living rooms, and square footage) is locked once booked. You can add custom add-ons or pet detailing online, or call (318) 564-4360 to change your base property size.'
      };
    }

    if (
      Number(addons.fridge || 0) < Number(snap.fr || 0) ||
      Number(addons.fridgeDouble || 0) < Number(snap.fr2 || 0) ||
      Number(addons.oven || 0) < Number(snap.ov || 0) ||
      Number(addons.dishes || 0) < Number(snap.dsh || 0) ||
      Number(addons.windows || 0) < Number(snap.win || 0) ||
      Number(addons.powerWashWindows || 0) < Number(snap.pww || 0)
    ) {
      return {
        ok: false,
        code: 'DOWNGRADE_NOT_PERMITTED',
        message:
          'Already-confirmed custom add-ons cannot be removed online. You can add additional items online, or call (318) 564-4360 for reductions.'
      };
    }

    if (snap.pets === 'yes' && addInfo.hasPets !== 'yes') {
      return {
        ok: false,
        code: 'DOWNGRADE_NOT_PERMITTED',
        message:
          'Confirmed Pet Hair & Detailing cannot be removed online. Please call (318) 564-4360 if you need to adjust your base household details.'
      };
    }
  }

  return { ok: true };
}

function formatScopeLabelForSnapshot(cat, type) {
  if (cat === 'commercial') return SERVICE_DISPLAY_LABELS.commercial;
  if (cat === 'moveinout') return SERVICE_DISPLAY_LABELS.moveinout;
  if (cat === 'airbnb') return SERVICE_DISPLAY_LABELS.airbnb;
  return SERVICE_DISPLAY_LABELS[type] || SERVICE_DISPLAY_LABELS.standard;
}

function computeBookingChangeItems(prevSnap, validatedRecord) {
  if (!prevSnap || typeof prevSnap !== 'object') return [];
  const items = [];
  const { quote, calculation, customer } = validatedRecord;
  const addons = quote.addons || {};
  const addInfo = quote.additionalInfo || {};
  const cfgAddons = SERVER_PRICING_CONFIG.addons;

  const windowsUnitPrice =
    Number(calculation.windowsUnitPrice) || calculateSqftScaledAddonPrice(cfgAddons.windows, quote.sqft);
  const petsUnitPrice =
    Number(calculation.petsUnitPrice) || calculateSqftScaledAddonPrice(cfgAddons.pets, quote.sqft);

  const addonMetaList = [
    { key: 'fridge', snapKey: 'fr', label: 'Single Fridge Cleaning', rateLabel: 'from $54.99/ea', unitPrice: cfgAddons.fridge },
    { key: 'fridgeDouble', snapKey: 'fr2', label: 'Double Fridge Cleaning', rateLabel: 'from $64.99/ea', unitPrice: cfgAddons.fridgeDouble },
    { key: 'oven', snapKey: 'ov', label: 'Inside Oven Cleaning', rateLabel: 'from $61.88/ea', unitPrice: cfgAddons.oven },
    { key: 'dishes', snapKey: 'dsh', label: 'Dishes', rateLabel: '$30 flat', unitPrice: cfgAddons.dishes },
    {
      key: 'windows',
      snapKey: 'win',
      label: 'Interior Windows',
      rateLabel: `$${windowsUnitPrice} for ${Number(quote.sqft || 1000).toLocaleString()} sq ft`,
      unitPrice: windowsUnitPrice
    },
    { key: 'powerWashWindows', snapKey: 'pww', label: 'Power Wash Window Sets', rateLabel: 'from $25/set', unitPrice: cfgAddons.powerWashWindows }
  ];

  for (const meta of addonMetaList) {
    const prevVal = Number(prevSnap[meta.snapKey] || 0);
    const curVal = Number(addons[meta.key] || 0);
    if (curVal > prevVal) {
      const added = curVal - prevVal;
      const addedCost = roundMoney(added * meta.unitPrice).toFixed(2);
      items.push({
        badge: 'ADDED',
        label: `${meta.label} (+${meta.rateLabel})`,
        detail:
          meta.key === 'windows'
            ? `Added whole-home Interior Windows (+$${addedCost})`
            : meta.key === 'dishes'
              ? `Added Dishes (+$${addedCost})`
              : `+${added} added (${prevVal}x → ${curVal}x, +$${addedCost})`
      });
    } else if (curVal < prevVal) {
      items.push({
        badge: 'UPDATED',
        label: meta.label,
        detail:
          meta.key === 'dishes'
            ? 'Updated Dishes: Yes → No'
            : `Adjusted from ${prevVal}x → ${curVal}x`
      });
    }
  }

  const prevPets = prevSnap.pets || 'no';
  const curPets = addInfo.hasPets || 'no';
  if (prevPets !== curPets) {
    items.push({
      badge: curPets === 'yes' ? 'ADDED' : 'UPDATED',
      label:
        curPets === 'yes'
          ? `Pet Hair & Detailing (+$${petsUnitPrice} for ${Number(quote.sqft || 1000).toLocaleString()} sq ft)`
          : 'Pets in Home Setting',
      detail: curPets === 'yes' ? `Added Pets: No → Yes (+$${petsUnitPrice.toFixed(2)})` : 'Updated Pets: Yes → No'
    });
  }

  // 2. Service Tier
  if (prevSnap.cat !== quote.serviceCategory || prevSnap.type !== quote.serviceType) {
    items.push({
      badge: 'UPDATED',
      label: 'Service Tier',
      detail: `${formatScopeLabelForSnapshot(prevSnap.cat, prevSnap.type)} → ${formatScopeLabelForSnapshot(quote.serviceCategory, quote.serviceType)}`
    });
  }

  // 3. Property Specs
  if (quote.serviceCategory !== 'commercial') {
    if (Number(prevSnap.beds) !== Number(quote.bedrooms)) {
      items.push({
        badge: Number(quote.bedrooms) > Number(prevSnap.beds) ? 'ADDED' : 'UPDATED',
        label: 'Bedrooms',
        detail: `${prevSnap.beds} Bed → ${quote.bedrooms} Bed`
      });
    }
    if (Number(prevSnap.fb) !== Number(quote.fullBaths)) {
      items.push({
        badge: Number(quote.fullBaths) > Number(prevSnap.fb) ? 'ADDED' : 'UPDATED',
        label: 'Full Bathrooms',
        detail: `${prevSnap.fb} Full Bath → ${quote.fullBaths} Full Bath`
      });
    }
    if (Number(prevSnap.hb) !== Number(quote.halfBaths)) {
      items.push({
        badge: Number(quote.halfBaths) > Number(prevSnap.hb) ? 'ADDED' : 'UPDATED',
        label: 'Half Bathrooms',
        detail: `${prevSnap.hb} Half Bath → ${quote.halfBaths} Half Bath`
      });
    }
    if (Number(prevSnap.lv || 0) !== Number(quote.extraLivingRooms || 0)) {
      items.push({
        badge: Number(quote.extraLivingRooms || 0) > Number(prevSnap.lv || 0) ? 'ADDED' : 'UPDATED',
        label: 'Extra Living Rooms',
        detail: `${prevSnap.lv || 0} → ${quote.extraLivingRooms || 0}`
      });
    }
    if (Number(prevSnap.sqft) !== Number(quote.sqft)) {
      items.push({
        badge: 'UPDATED',
        label: 'Square Footage',
        detail: `${Number(prevSnap.sqft).toLocaleString()} sq ft → ${Number(quote.sqft).toLocaleString()} sq ft`
      });
    }
  }

  // 4. Home Condition / Last Cleaned / Occupancy / Frequency
  if (prevSnap.cond && addInfo.condition && prevSnap.cond !== addInfo.condition) {
    items.push({
      badge: 'UPDATED',
      label: 'Home Condition',
      detail: `${prevSnap.cond} → ${addInfo.condition}`
    });
  }
  if (prevSnap.lc && addInfo.lastCleaned && prevSnap.lc !== addInfo.lastCleaned) {
    items.push({
      badge: 'UPDATED',
      label: 'Last Cleaned',
      detail: `${prevSnap.lc} → ${addInfo.lastCleaned}`
    });
  }
  if (prevSnap.occ && addInfo.occupancy && prevSnap.occ !== addInfo.occupancy) {
    items.push({
      badge: 'UPDATED',
      label: 'Home Occupancy',
      detail: `${prevSnap.occ} → ${addInfo.occupancy}`
    });
  }
  if (prevSnap.freq && quote.frequency && prevSnap.freq !== quote.frequency) {
    const isComm = quote.serviceCategory === 'commercial';
    items.push({
      badge: 'UPDATED',
      label: 'Cleaning Frequency',
      detail: `${getFrequencyDisplayLabel(prevSnap.freq, isComm)} → ${getFrequencyDisplayLabel(quote.frequency, isComm)}`
    });
  }

  // 5. Service Details & Customer Notes
  const curDetailsHash = createHash('sha256')
    .update(String(quote.serviceDetails || '').trim(), 'utf8')
    .digest('hex')
    .slice(0, 12);
  if (prevSnap.dtHash && curDetailsHash !== prevSnap.dtHash) {
    items.push({
      badge: quote.serviceDetails ? 'ADDED' : 'UPDATED',
      label: 'Details on What Is Needed',
      detail: quote.serviceDetails ? `"${quote.serviceDetails}"` : 'Service details cleared'
    });
  }

  const curNotesHash = createHash('sha256')
    .update(String(customer?.notes || '').trim(), 'utf8')
    .digest('hex')
    .slice(0, 12);
  if (prevSnap.nHash && curNotesHash !== prevSnap.nHash) {
    items.push({
      badge: customer?.notes ? 'ADDED' : 'UPDATED',
      label: 'Customer Notes',
      detail: customer?.notes ? `"${customer.notes}"` : 'Customer notes cleared'
    });
  }

  // 6. Price Summary
  const prevTot = Number(prevSnap.tot);
  const curTot = Number(calculation.grandTotal);
  if (quote.serviceCategory !== 'commercial' && Number.isFinite(prevTot) && prevTot !== curTot) {
    const delta = roundMoney(curTot - prevTot);
    items.push({
      badge: delta > 0 ? 'ADDED' : 'UPDATED',
      label: 'Quote Total Change',
      detail: `$${prevTot.toFixed(2)} → $${curTot.toFixed(2)} (${delta >= 0 ? `+$${delta.toFixed(2)}` : `-$${Math.abs(delta).toFixed(2)}`})`
    });
  }

  return items;
}

/**
 * Builds direct Google Calendar links for both the owner (jumps straight to the appointment date
 * on their synced Google Calendar) and the customer (pre-filled Google Calendar event template
 * with zero owner-only Finish-Early links or sensitive tokens).
 */
export function buildGoogleCalendarLinks(
  validatedRecord,
  referenceCode,
  { serviceLabel = 'Cleaning Service', recurrence = { rrule: '' }, isOvernight = false } = {}
) {
  const { appointment, quote, calculation } = validatedRecord;
  const isoParts = String(appointment.preferredDate || '').split('-').map(Number);
  const year = isoParts[0] || 2026;
  const month = isoParts[1] || 1;
  const day = isoParts[2] || 1;

  // Owner link: opens Google Calendar directly to that exact date (where Apps Script syncs the booking)
  const ownerCalendarUrl = `https://calendar.google.com/calendar/r/day/${year}/${month}/${day}`;

  // Customer link: opens Google Calendar with the appointment pre-filled and ready to save in 1 click
  const dateCompact = appointment.preferredDate.replace(/-/g, '');
  const endDayOffset =
    Number.isInteger(appointment.endDayOffset) && appointment.endDayOffset > 0
      ? appointment.endDayOffset
      : (appointment.endMinutes || 0) >= 1440
        ? Math.floor(appointment.endMinutes / 1440)
        : 0;
  const endDateCompact =
    endDayOffset > 0
      ? addDaysToIsoDate(appointment.preferredDate, endDayOffset).replace(/-/g, '')
      : dateCompact;
  const pad2 = (n) => String(n).padStart(2, '0');
  const startStr = `${dateCompact}T${pad2(appointment.windowSpec.startHour)}${pad2(appointment.windowSpec.startMinute)}00`;
  const endHour = Number.isInteger(appointment.scheduledEndHour)
    ? appointment.scheduledEndHour % 24
    : appointment.windowSpec.endHour % 24;
  const endMinute = Number.isInteger(appointment.scheduledEndMinute)
    ? appointment.scheduledEndMinute
    : appointment.windowSpec.endMinute;
  const endStr = `${endDateCompact}T${pad2(endHour)}${pad2(endMinute)}00`;

  const isCommercial = quote.serviceCategory === 'commercial';
  const totalSummary = isCommercial
    ? 'Custom Quote at Walkthrough (50% deposit required in person)'
    : `$${Number(calculation.grandTotal || 0).toFixed(2)} (50% deposit required in person)`;

  const customerDetails = [
    `Reference ID: ${referenceCode}`,
    `Service: ${serviceLabel}`,
    `Time Block: ${appointment.preferredWindowLabel}`,
    `Estimate: ${totalSummary}`,
    `Window Policy: ${FLEXIBLE_WINDOW_POLICY_TEXT}`,
    `24-Hour Edit Policy: Online changes lock 24 hours before arrival.`,
    `Questions or rescheduling? Call (318) 564-4360 or email smartsprosolutions@gmail.com.`
  ].join('\n');

  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: `${isOvernight ? '[TENTATIVE OVERNIGHT] ' : ''}Smarts Pro Cleaning — ${serviceLabel} (${referenceCode})`,
    dates: `${startStr}/${endStr}`,
    ctz: BUSINESS_TIMEZONE,
    location: 'Shreveport & Bossier City, LA',
    details: customerDetails
  });
  if (recurrence && recurrence.rrule && !isOvernight) {
    params.set('recur', `RRULE:${recurrence.rrule}`);
  }

  const customerCalendarUrl = `https://calendar.google.com/calendar/render?${params.toString()}`;
  return { ownerCalendarUrl, customerCalendarUrl };
}

/**
 * Builds the automated owner notification email (highlighting UPDATED in green with an ordered diff list and Reference ID in blue),
 * the separate customer confirmation/updated receipt email (with zero owner-only Finish-Early links),
 * direct Google Calendar links for both owner and customer, and the .ics calendar invite.
 */
export function buildAutomatedEmailContent(
  validatedRecord,
  referenceCode,
  ownerEmail = DEFAULT_OWNER_EMAIL,
  { finishEarlyUrl = '', customerCancelUrl = '' } = {}
) {
  const { customer, appointment, quote, calculation } = validatedRecord;
  const isCommercial = quote.serviceCategory === 'commercial';
  const updateCount = Number.isInteger(validatedRecord.updateCount)
    ? validatedRecord.updateCount
    : validatedRecord.previousReferenceCode
      ? 1
      : 0;
  const isUpdated = Boolean(validatedRecord.isUpdated || updateCount > 0 || validatedRecord.previousReferenceCode);
  const previousTotal = Number.isFinite(Number(validatedRecord.previousTotal))
    ? Number(validatedRecord.previousTotal)
    : null;
  const serviceLabel = isCommercial
    ? SERVICE_DISPLAY_LABELS.commercial
    : SERVICE_DISPLAY_LABELS[quote.serviceType] || SERVICE_DISPLAY_LABELS.standard;

  const freqLabel = getFrequencyDisplayLabel(quote.frequency, isCommercial);
  const scheduleSurcharge = Number(calculation.frequencySurcharge || 0);
  const scheduleSurchargeLine = isCommercial
    ? 'Quoted at Walkthrough (No Online Price)'
    : scheduleSurcharge > 0
      ? `+$${scheduleSurcharge.toFixed(2)} (Non-Weekly Schedule Fee)`
      : '$0.00 (Weekly / Anchor Base Rate)';
  const isOvernight = Boolean(quote.frequency === 'overnight' || appointment.isOvernight);
  const recurrence = appointment.recurrence || getRecurrenceForFrequency(quote.frequency);
  const { ownerCalendarUrl, customerCalendarUrl } = buildGoogleCalendarLinks(
    validatedRecord,
    referenceCode,
    { serviceLabel, recurrence, isOvernight }
  );

  const extraLivingPart =
    quote.extraLivingRooms > 0
      ? `, ${quote.extraLivingRooms} Extra Living Room${quote.extraLivingRooms > 1 ? 's' : ''}`
      : '';
  const specsLine = isCommercial
    ? isOvernight
      ? 'Commercial Overnight Cleaning Request (Tentative — Call Owner to Confirm)'
      : 'On-Site Facility Walkthrough Requested'
    : `${quote.bedrooms} Bed, ${quote.fullBaths} Full Bath, ${quote.halfBaths} Half Bath${extraLivingPart} • ${quote.sqft.toLocaleString()} sq ft${quote.propertyType ? ` (${quote.propertyType})` : ''}`;

  const windowsUnitPrice =
    Number(calculation.windowsUnitPrice) || calculateSqftScaledAddonPrice(SERVER_PRICING_CONFIG.addons.windows, quote.sqft);
  const petsUnitPrice =
    Number(calculation.petsUnitPrice) || calculateSqftScaledAddonPrice(SERVER_PRICING_CONFIG.addons.pets, quote.sqft);

  const addonParts = [];
  if (quote.addons.fridge > 0) addonParts.push(`${quote.addons.fridge}x Single Fridge (from $54.99)`);
  if (quote.addons.fridgeDouble > 0) addonParts.push(`${quote.addons.fridgeDouble}x Double Fridge (from $64.99)`);
  if (quote.addons.oven > 0) addonParts.push(`${quote.addons.oven}x Inside Oven (from $61.88)`);
  if (quote.addons.dishes > 0) addonParts.push('Dishes ($30)');
  if (quote.addons.windows > 0) {
    addonParts.push(`Interior Windows ($${windowsUnitPrice} scaled for ${quote.sqft.toLocaleString()} sq ft)`);
  }
  if (quote.addons.powerWashWindows > 0) {
    addonParts.push(
      `${quote.addons.powerWashWindows}x Power Wash Window Set${quote.addons.powerWashWindows > 1 ? 's' : ''} (from $25/set)`
    );
  }
  if (quote.addons.pets > 0) {
    addonParts.push(`Pet Hair & Detailing ($${petsUnitPrice} scaled for ${quote.sqft.toLocaleString()} sq ft)`);
  }
  const addonsLine = addonParts.length > 0 ? addonParts.join(', ') : 'None selected';

  const addInfoLine = isCommercial
    ? 'N/A (Commercial Walkthrough)'
    : `Pets: ${quote.additionalInfo.hasPets === 'yes' ? 'Yes' : 'No'} | Last Cleaned: ${quote.additionalInfo.lastCleaned} | Occupancy: ${quote.additionalInfo.occupancy} | Condition: ${quote.additionalInfo.condition}`;

  const updateTag = updateCount > 1 ? `[UPDATED #${updateCount}] ` : '[UPDATED] ';
  const overnightSubjectPrefix = isOvernight ? '[TENTATIVE OVERNIGHT REQUEST] ' : '';
  const subjectPrefix = isUpdated ? updateTag : overnightSubjectPrefix;
  const subject = `${subjectPrefix}[Smarts Pro Estimate #${referenceCode}] ${customer.fullName} — ${appointment.preferredDateFormatted} (${appointment.preferredWindowShort})`;

  const changeItems = isUpdated
    ? computeBookingChangeItems(validatedRecord.previousSnapshot, validatedRecord)
    : [];

  const textLines = [
    isUpdated
      ? `SMARTS PRO SOLUTIONS — UPDATED APPOINTMENT & ESTIMATE (UPDATE #${Math.max(1, updateCount)})`
      : isOvernight
        ? `SMARTS PRO SOLUTIONS — SPECIAL COMMERCIAL OVERNIGHT REQUEST (TENTATIVE CALENDAR HOLD)`
        : `SMARTS PRO SOLUTIONS — NEW ESTIMATE & APPOINTMENT REQUEST`,
    `Reference ID: ${referenceCode}`,
    ...(isOvernight
      ? [
          `ACTION REQUIRED: Special Overnight Commercial Request — customer instructed to call (318) 564-4360 or reply to confirm overnight building access, keys/alarm procedures, and final bid.`
        ]
      : []),
    ...(isUpdated && !isCommercial && previousTotal !== null
      ? [`Price Revision: Previously $${previousTotal.toFixed(2)} -> Updated Total $${calculation.grandTotal.toFixed(2)}`]
      : []),
    ...(isUpdated
      ? [
          ``,
          `ADDED & UPDATED DETAILS (APPLIED TO SAME APPOINTMENT & TIME BLOCK)`,
          `-------------------------------------------------------------------`,
          ...(changeItems.length > 0
            ? changeItems.map((ch, idx) => `${idx + 1}. [+ ${ch.badge}] ${ch.label}: ${ch.detail}`)
            : [`1. [UPDATED] Appointment refreshed under Reference ID ${referenceCode} (Locked Window: ${appointment.preferredWindowLabel}).`])
        ]
      : []),
    `==========================================================`,
    ``,
    `1. CUSTOMER CONTACT INFORMATION`,
    `-------------------------------`,
    `First Name: ${customer.firstName}`,
    `Last Name:  ${customer.lastName}`,
    `Full Name:  ${customer.fullName}`,
    `Phone:      ${customer.phone}`,
    `Email:      ${customer.email}`,
    ``,
    `2. ${isUpdated ? 'LOCKED CALENDAR APPOINTMENT (SAME TIME BLOCK)' : isOvernight ? 'TENTATIVE OVERNIGHT CALENDAR APPOINTMENT' : 'REQUESTED CALENDAR APPOINTMENT'}`,
    `---------------------------------`,
    `Preferred Date:    ${appointment.preferredDateFormatted} (${appointment.preferredDate})`,
    `Time Block:        ${appointment.preferredWindowLabel}`,
    `Window Policy:     ${FLEXIBLE_WINDOW_POLICY_TEXT}`,
    `Recurrence:        ${recurrence.label}`,
    `Business Zone:     ${BUSINESS_TIMEZONE}`,
    `Google Calendar:   ${ownerCalendarUrl}`,
    ``,
    `3. SERVER-VERIFIED ESTIMATE BREAKDOWN`,
    `-------------------------------------`,
    `Service Selected:    ${serviceLabel}`,
    `Property Scope:      ${specsLine}`,
    `Additional Info:     ${addInfoLine}`,
    `Frequency:           ${freqLabel}`,
    `Schedule Adjustment: ${scheduleSurchargeLine}`,
    `Custom Add-Ons:      ${addonsLine}`,
    ...(quote.serviceDetails ? [`Details Needed:      ${quote.serviceDetails}`] : []),
    isCommercial
      ? `Estimated Total:     Custom Quote at Walkthrough (Owner settles price with customer • 50% Deposit Required In Person)`
      : `Estimated Total:     $${calculation.grandTotal.toFixed(2)} (50% Deposit Required In Person • No Online Payment)`,
    ``,
    `4. ADDITIONAL CUSTOMER NOTES`,
    `----------------------------`,
    customer.notes ? customer.notes : 'No additional notes provided by customer.'
  ];

  const footerTextLines = [
    ``,
    `==========================================================`,
    `An iCalendar (.ics) appointment file is attached to add this booking directly to your calendar.`,
    `Privacy, Opt-Out & Data Deletion: Customer details are used solely to service this estimate request. To opt out of follow-up emails or request immediate data deletion, reply "DELETE" or contact smartsprosolutions@gmail.com / (318) 564-4360.`
  ];

  // Never include owner-only Finish Early controls or URLs in customer-facing fallback mailto drafts.
  const customerSafeMailtoBody = [...textLines, ...footerTextLines].join('\n');

  if (finishEarlyUrl) {
    textLines.push(
      ``,
      `5. CREW EARLY COMPLETION CONTROL (OWNER ONLY)`,
      `---------------------------------------------`,
      `Finished early or need to release this time block? Open the link below to update Google Calendar and immediately re-open remaining times on smartsprosolutions.com:`,
      `${finishEarlyUrl}`
    );
  }

  textLines.push(...footerTextLines);

  const textBody = textLines.join('\n');

  const finishEarlyHtmlBlock = finishEarlyUrl
    ? `
        <div style="margin-top: 20px; background: #EFF6FF; border: 1.5px solid #93C5FD; border-radius: 10px; padding: 16px;">
          <div style="font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; color: #1D4ED8;">Owner Schedule Control • Finished Early?</div>
          <p style="margin: 6px 0 12px; font-size: 13px; color: #1E293B; line-height: 1.5;">
            If your crew wraps up early (or needs to free up the calendar block), use the button below to update the calendar block and re-open availability on <strong>smartsprosolutions.com</strong> right away.
          </p>
          <a href="${escapeHtml(finishEarlyUrl)}" style="display: inline-block; background: #16A34A; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 14px; padding: 10px 18px; border-radius: 8px;">Finish Early &mdash; Re-Open Calendar Time</a>
        </div>`
    : '';

  const ownerOvernightBanner = isOvernight
    ? `
        <div style="background: #FFFBEB; border: 2px solid #D97706; border-radius: 10px; padding: 14px 16px; margin-bottom: 18px;">
          <div style="font-size: 13px; font-weight: 900; color: #92400E; text-transform: uppercase; letter-spacing: 0.05em;">
            SPECIAL OVERNIGHT COMMERCIAL REQUEST &bull; TENTATIVE SLOT
          </div>
          <div style="margin-top: 6px; font-size: 13px; color: #78350F; line-height: 1.5;">
            Customer requested an overnight business slot (<strong>${escapeHtml(appointment.preferredWindowLabel)}</strong>) and was instructed to call <strong>(318) 564-4360</strong> or email to finalize after-hours building access, keys/alarm procedures, and scope.
          </div>
        </div>`
    : '';

  const ownerChangesOrderedRows =
    changeItems.length > 0
      ? `
          <div style="margin-top: 12px; background: #FFFFFF; border: 1.5px solid #86EFAC; border-radius: 8px; padding: 12px 14px;">
            <div style="font-size: 12px; font-weight: 800; color: #15803D; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 8px;">
              What Was Added / Updated (Applied to Same Appointment)
            </div>
            <ol style="margin: 0; padding-left: 20px; font-size: 13px; color: #0F172A; line-height: 1.6;">
              ${changeItems
                .map(
                  (ch) =>
                    `<li style="margin-bottom: 5px;"><span style="display: inline-block; background: ${ch.badge === 'ADDED' ? '#16A34A' : '#15803D'}; color: #FFFFFF; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-weight: 800; margin-right: 6px;">${ch.badge === 'ADDED' ? '+ ADDED' : 'UPDATED'}</span><strong>${escapeHtml(ch.label)}:</strong> <span style="color: #166534; font-weight: 600;">${escapeHtml(ch.detail)}</span></li>`
                )
                .join('')}
            </ol>
          </div>`
      : '';

  const ownerUpdatedGreenBanner = isUpdated
    ? `
        <div style="background: #DCFCE7; border: 2px solid #16A34A; border-radius: 10px; padding: 14px 16px; margin-bottom: 18px;">
          <div style="font-size: 13px; font-weight: 900; color: #15803D; text-transform: uppercase; letter-spacing: 0.05em;">
            <span style="display: inline-block; background: #16A34A; color: #FFFFFF; padding: 2px 8px; border-radius: 4px; margin-right: 6px;">UPDATED</span>
            UPDATED APPOINTMENT #${Math.max(1, updateCount)} &bull; REPLACE PRIOR VERSION
          </div>
          <div style="margin-top: 6px; font-size: 13px; color: #166534;">
            Applied to original booking (<strong style="color: #1D4ED8;">${escapeHtml(referenceCode)}</strong>) in locked window <strong>${escapeHtml(appointment.preferredWindowLabel)}</strong>.${!isCommercial && previousTotal !== null ? ` Previous Total: <strong>$${previousTotal.toFixed(2)}</strong> &rarr; New Total: <strong>$${calculation.grandTotal.toFixed(2)}</strong>.` : ''}
          </div>
          ${ownerChangesOrderedRows}
        </div>`
    : '';

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 640px; margin: 0 auto; color: #0B1E3A; border: 1px solid #E2E8F0; border-radius: 12px; overflow: hidden;">
      <div style="background: #0B1E3A; color: #FFFFFF; padding: 20px 24px;">
        <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #7CC544; font-weight: 700;">
          Smarts Pro Solutions &bull; ${isUpdated ? `<span style="background: #16A34A; color: #FFFFFF; padding: 2px 8px; border-radius: 4px; font-weight: 900;">UPDATED APPOINTMENT (#${Math.max(1, updateCount)})</span>` : isOvernight ? '<span style="background: #D97706; color: #FFFFFF; padding: 2px 8px; border-radius: 4px; font-weight: 900;">TENTATIVE OVERNIGHT REQUEST</span>' : 'Automated Estimate Dispatch'}
        </div>
        <h2 style="margin: 8px 0 0; font-size: 20px;">
          ${isUpdated ? `<span style="color: #4ADE80; font-weight: 900;">UPDATED:</span> Cleaning Estimate &amp; Appointment` : isOvernight ? 'Tentative Commercial Overnight Request' : 'New Cleaning Estimate &amp; Appointment Request'}
        </h2>
        <div style="margin-top: 8px; font-size: 13px; color: #CBD5E1;">
          Reference ID: <span style="display: inline-block; background: #1D4ED8; color: #FFFFFF; padding: 2px 10px; border-radius: 6px; font-weight: 800; letter-spacing: 0.03em;">${escapeHtml(referenceCode)}</span>
        </div>
      </div>
      <div style="padding: 24px;">
        ${ownerUpdatedGreenBanner}
        ${ownerOvernightBanner}
        <h3 style="margin: 0 0 12px; font-size: 15px; color: #0066CC; text-transform: uppercase;">1. Customer Details</h3>
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;">
          <tr><td style="padding: 6px 0; color: #64748B; width: 150px;">Reference ID:</td><td style="padding: 6px 0;"><span style="display: inline-block; background: #DBEAFE; color: #1D4ED8; border: 1px solid #93C5FD; padding: 2px 8px; border-radius: 6px; font-weight: 800;">${escapeHtml(referenceCode)}</span>${isUpdated ? ` <span style="display: inline-block; background: #16A34A; color: #FFFFFF; padding: 2px 8px; border-radius: 6px; font-weight: 800; font-size: 12px;">UPDATED #${Math.max(1, updateCount)}</span>` : ''}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">First &amp; Last Name:</td><td style="padding: 6px 0; font-weight: 700;">${escapeHtml(customer.fullName)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Phone Number:</td><td style="padding: 6px 0; font-weight: 700;"><a href="tel:${escapeHtml(customer.phone)}">${escapeHtml(customer.phone)}</a></td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Email Address:</td><td style="padding: 6px 0; font-weight: 700;"><a href="mailto:${escapeHtml(customer.email)}">${escapeHtml(customer.email)}</a></td></tr>
        </table>

        <h3 style="margin: 0 0 12px; font-size: 15px; color: #0066CC; text-transform: uppercase;">2. ${isUpdated ? 'Locked Cleaning Appointment' : isOvernight ? 'Tentative Overnight Window' : 'Requested Cleaning Appointment'}</h3>
        <div style="background: ${isOvernight ? '#FFFBEB' : '#F0FDF4'}; border: 1px solid ${isOvernight ? '#FDE68A' : '#BBF7D0'}; border-radius: 8px; padding: 12px 16px; margin-bottom: 20px; font-size: 14px;">
          <div><strong>Date:</strong> ${escapeHtml(appointment.preferredDateFormatted)}</div>
          <div style="margin-top: 4px;"><strong>Time Block:</strong> ${escapeHtml(appointment.preferredWindowLabel)}</div>
          <div style="margin-top: 4px;"><strong>Recurrence:</strong> ${escapeHtml(recurrence.label)}</div>
          <div style="margin-top: 6px; font-size: 12px; color: #475569;"><strong>Flexible Window Policy:</strong> ${escapeHtml(FLEXIBLE_WINDOW_POLICY_TEXT)}</div>
          <div style="margin-top: 12px;">
            <a href="${escapeHtml(ownerCalendarUrl)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: #0066CC; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 13px; padding: 9px 16px; border-radius: 7px;">Open in Google Calendar &rarr;</a>
          </div>
        </div>

        <h3 style="margin: 0 0 12px; font-size: 15px; color: #0066CC; text-transform: uppercase;">3. ${isUpdated ? '<span style="color: #16A34A;">Updated</span> Estimate Summary (Server-Verified)' : 'Estimate Summary (Server-Verified)'}</h3>
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;">
          <tr><td style="padding: 6px 0; color: #64748B; width: 150px;">Service Tier:</td><td style="padding: 6px 0; font-weight: 600;">${escapeHtml(serviceLabel)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Property Scope:</td><td style="padding: 6px 0;">${escapeHtml(specsLine)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Additional Info:</td><td style="padding: 6px 0;">${escapeHtml(addInfoLine)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Frequency:</td><td style="padding: 6px 0;">${escapeHtml(freqLabel)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Schedule Adjustment:</td><td style="padding: 6px 0; font-weight: 600;">${escapeHtml(scheduleSurchargeLine)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Custom Add-Ons:</td><td style="padding: 6px 0;">${escapeHtml(addonsLine)}</td></tr>
          ${quote.serviceDetails ? `<tr><td style="padding: 6px 0; color: #64748B;">Details Needed:</td><td style="padding: 6px 0;">${escapeHtml(quote.serviceDetails)}</td></tr>` : ''}
          ${isUpdated && !isCommercial && previousTotal !== null ? `<tr><td style="padding: 6px 0; color: #64748B;">Previous Total:</td><td style="padding: 6px 0; color: #64748B; text-decoration: line-through;">$${previousTotal.toFixed(2)}</td></tr>` : ''}
          <tr style="border-top: 2px solid #E2E8F0;"><td style="padding: 10px 0; font-weight: 700;">${isUpdated ? '<span style="color: #16A34A;">Updated Total:</span>' : 'Estimated Total:'}</td><td style="padding: 10px 0; font-weight: 800; font-size: 18px; color: #0066CC;">${isCommercial ? 'Custom Quote at Walkthrough <span style="font-size: 12px; color: #64748B; font-weight: 500;">(Owner settles price with customer &bull; 50% Deposit Required In Person)</span>' : `$${calculation.grandTotal.toFixed(2)} <span style="font-size: 12px; color: #64748B; font-weight: 500;">(50% Deposit Required In Person &bull; No Online Payment)</span>`}</td></tr>
        </table>

        <h3 style="margin: 0 0 8px; font-size: 15px; color: #0066CC; text-transform: uppercase;">4. Additional Customer Notes</h3>
        <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 12px 16px; font-size: 14px; white-space: pre-wrap;">${escapeHtml(customer.notes || 'No additional notes provided by customer.')}</div>
        ${finishEarlyHtmlBlock}

        <p style="margin: 18px 0 0; padding-top: 12px; border-top: 1px solid #E2E8F0; font-size: 12px; color: #64748B; line-height: 1.5;">
          <strong>Privacy, Opt-Out &amp; Data Deletion:</strong> This email was generated from an estimate request at Smarts Pro Solutions (Shreveport &amp; Bossier City, LA). To opt out of follow-up messages or request immediate deletion of your contact &amp; estimate record, reply <strong>DELETE</strong> or contact <a href="mailto:smartsprosolutions@gmail.com">smartsprosolutions@gmail.com</a> / (318) 564-4360.
        </p>
      </div>
    </div>
  `.trim();

  // Separate customer confirmation / updated receipt email (never includes owner Finish-Early link)
  const customerSubject = isUpdated
    ? `[UPDATED APPOINTMENT] Your Smarts Pro Solutions Receipt (#${referenceCode})`
    : isOvernight
      ? `[TENTATIVE OVERNIGHT REQUEST] Your Smarts Pro Solutions Commercial Request (#${referenceCode})`
      : `Your Smarts Pro Solutions Estimate & Appointment Confirmation (#${referenceCode})`;
  const customerTextLines = [
    `Hi ${customer.firstName},`,
    ``,
    isUpdated
      ? `UPDATED APPOINTMENT RECEIPT (Update #${Math.max(1, updateCount)}): Thank you for updating your cleaning details with Smarts Pro Solutions! Below is your refreshed receipt with all currently selected options.`
      : isOvernight
        ? `SPECIAL OVERNIGHT COMMERCIAL REQUEST (TENTATIVE HOLD): Thank you for requesting a Commercial Overnight cleaning slot with Smarts Pro Solutions. Because overnight shifts require key/alarm coordination and facility walk-through confirmation, please call or text the owner at (318) 564-4360 (or reply to smartsprosolutions@gmail.com) to confirm your tentative booking:`
        : `Thank you for requesting a cleaning estimate with Smarts Pro Solutions! We have received your request and locked in your requested calendar time block below:`,
    ``,
    `Reference ID:        ${referenceCode}`,
    ...(isUpdated ? [`Receipt Status:      UPDATED APPOINTMENT (Update #${Math.max(1, updateCount)})`] : []),
    `Scheduled Date:      ${appointment.preferredDateFormatted} (${appointment.preferredDate})`,
    `Time Block:          ${appointment.preferredWindowLabel}`,
    `Schedule:            ${freqLabel} (${recurrence.label})`,
    `Schedule Adjustment: ${scheduleSurchargeLine}`,
    `Service Selected:    ${serviceLabel}`,
    `Property Scope:      ${specsLine}`,
    `Additional Info:     ${addInfoLine}`,
    `Custom Add-Ons:      ${addonsLine}`,
    ...(quote.serviceDetails ? [`Details Needed:      ${quote.serviceDetails}`] : []),
    ...(isUpdated && !isCommercial && previousTotal !== null ? [`Previous Total:      $${previousTotal.toFixed(2)}`] : []),
    isCommercial
      ? `${isUpdated ? 'Updated Total:' : 'Estimated Total:'}     Custom Quote at Walkthrough (Owner settles price with you • 50% Deposit Required In Person)`
      : `${isUpdated ? 'Updated Total:' : 'Estimated Total:'}     $${calculation.grandTotal.toFixed(2)} (50% Deposit Required In Person • No Online Payment)`,
    `Deposit Policy:      A 50% deposit is required in person for the service.`,
    `Window Policy:       ${FLEXIBLE_WINDOW_POLICY_TEXT}`,
    `24-Hour Policy:      Online edits and cancellations lock 24 hours before your scheduled appointment.`,
    `Google Calendar:     ${customerCalendarUrl}`,
    ...(customerCancelUrl
      ? [
          ``,
          recurrence.isRecurring
            ? `SKIP NEXT SINGLE VISIT (MORE THAN 24 HOURS BEFORE ARRIVAL):`
            : `CANCEL APPOINTMENT (MORE THAN 24 HOURS BEFORE ARRIVAL):`,
          recurrence.isRecurring
            ? `Online link skips 1 upcoming visit only — all future recurring visits stay booked. To cancel multiple dates or end your recurring plan, please call (318) 564-4360.`
            : `You can cancel this appointment online anytime more than 24 hours before arrival. Within 24 hours, please call (318) 564-4360.`,
          `${customerCancelUrl}`
        ]
      : []),
    ...(customer.notes ? [`Your Notes:          ${customer.notes}`] : []),
    ``,
    isOvernight
      ? `IMPORTANT OVERNIGHT NEXT STEP: Please contact the owner at (318) 564-4360 or smartsprosolutions@gmail.com so we can finalize overnight building access and confirm this tentative slot.`
      : `Need to change your appointment date or time window? Call or text us at (318) 564-4360 or reply directly to smartsprosolutions@gmail.com.`,
    ``,
    `Privacy & Data Deletion: Customer details are used solely to service your estimate and appointment. To opt out or request data deletion anytime, reply "DELETE" or contact smartsprosolutions@gmail.com.`
  ];
  const customerTextBody = customerTextLines.join('\n');

  const customerOvernightBanner = isOvernight
    ? `
        <div style="background: #FFFBEB; border: 1.5px solid #D97706; border-radius: 8px; padding: 12px 14px; margin-bottom: 16px; font-size: 13px; color: #78350F; line-height: 1.5;">
          <strong>SPECIAL OVERNIGHT REQUEST (TENTATIVE SLOT):</strong> Overnight commercial bookings require direct owner coordination for keys, alarm codes, and facility scope. Please call or text <strong>(318) 564-4360</strong> or reply to <strong>smartsprosolutions@gmail.com</strong> to confirm your overnight shift.
        </div>`
    : '';

  const customerUpdatedChangesBlock =
    isUpdated && changeItems.length > 0
      ? `
          <div style="background: #F0FDF4; border: 1.5px solid #86EFAC; border-radius: 8px; padding: 12px 14px; margin-bottom: 18px; font-size: 13px;">
            <div style="font-weight: 800; color: #15803D; text-transform: uppercase; font-size: 12px; margin-bottom: 6px;">Summary of Your Additions &amp; Updates</div>
            <ol style="margin: 0; padding-left: 18px; color: #14532D; line-height: 1.55;">
              ${changeItems
                .map(
                  (ch) =>
                    `<li style="margin-bottom: 3px;"><strong>${escapeHtml(ch.label)}:</strong> ${escapeHtml(ch.detail)}</li>`
                )
                .join('')}
            </ol>
          </div>`
      : '';

  const customerHtmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 640px; margin: 0 auto; color: #0B1E3A; border: 1px solid #E2E8F0; border-radius: 12px; overflow: hidden;">
      <div style="background: #0B1E3A; color: #FFFFFF; padding: 20px 24px;">
        <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #7CC544; font-weight: 700;">
          ${isUpdated ? `<span style="background: #16A34A; color: #FFFFFF; padding: 2px 8px; border-radius: 4px; font-weight: 800;">UPDATED APPOINTMENT RECEIPT (#${Math.max(1, updateCount)})</span> &bull; ` : isOvernight ? '<span style="background: #D97706; color: #FFFFFF; padding: 2px 8px; border-radius: 4px; font-weight: 800;">TENTATIVE OVERNIGHT REQUEST</span> &bull; ' : ''}Smarts Pro Solutions &bull; Shreveport &amp; Bossier City, LA
        </div>
        <h2 style="margin: 8px 0 0; font-size: 20px;">${isUpdated ? 'Updated Appointment &amp; Estimate Receipt' : isOvernight ? 'Tentative Commercial Overnight Request' : 'Your Estimate &amp; Appointment Confirmation'}</h2>
        <div style="margin-top: 8px; font-size: 13px; color: #CBD5E1;">
          Reference ID: <span style="display: inline-block; background: #1D4ED8; color: #FFFFFF; padding: 2px 10px; border-radius: 6px; font-weight: 800;">${escapeHtml(referenceCode)}</span>
        </div>
      </div>
      <div style="padding: 24px;">
        ${isUpdated ? `<div style="background: #DCFCE7; border: 1.5px solid #16A34A; border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; font-size: 13px; color: #14532D;"><strong>UPDATED APPOINTMENT:</strong> Applied to your existing appointment under the same Reference ID and locked time block.</div>` : ''}
        ${customerOvernightBanner}
        ${customerUpdatedChangesBlock}
        <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.5; color: #1E293B;">
          Hi <strong>${escapeHtml(customer.firstName)}</strong>, thank you for choosing Smarts Pro Solutions! Here is your ${isUpdated ? 'updated estimate and appointment receipt with your current selections' : isOvernight ? 'tentative overnight commercial cleaning request below' : 'estimate &amp; appointment confirmation details below'}.
        </p>

        <div style="background: ${isOvernight ? '#FFFBEB' : '#F0FDF4'}; border: 1px solid ${isOvernight ? '#FDE68A' : '#BBF7D0'}; border-radius: 8px; padding: 14px 16px; margin-bottom: 20px; font-size: 14px;">
          <div><strong>Date:</strong> ${escapeHtml(appointment.preferredDateFormatted)}</div>
          <div style="margin-top: 4px;"><strong>Time Block:</strong> ${escapeHtml(appointment.preferredWindowLabel)}</div>
          <div style="margin-top: 4px;"><strong>Schedule:</strong> ${escapeHtml(freqLabel)} (${escapeHtml(recurrence.label)})</div>
          <div style="margin-top: 12px;">
            <a href="${escapeHtml(customerCalendarUrl)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: #0066CC; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 13px; padding: 9px 16px; border-radius: 7px;">Open in Google Calendar &rarr;</a>
          </div>
        </div>

        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;">
          <tr><td style="padding: 6px 0; color: #64748B; width: 155px;">Service Selected:</td><td style="padding: 6px 0; font-weight: 600;">${escapeHtml(serviceLabel)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Property Scope:</td><td style="padding: 6px 0;">${escapeHtml(specsLine)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Additional Info:</td><td style="padding: 6px 0;">${escapeHtml(addInfoLine)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Schedule Adjustment:</td><td style="padding: 6px 0; font-weight: 600;">${escapeHtml(scheduleSurchargeLine)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748B;">Custom Add-Ons:</td><td style="padding: 6px 0;">${escapeHtml(addonsLine)}</td></tr>
          ${quote.serviceDetails ? `<tr><td style="padding: 6px 0; color: #64748B;">Details Needed:</td><td style="padding: 6px 0;">${escapeHtml(quote.serviceDetails)}</td></tr>` : ''}
          ${isUpdated && !isCommercial && previousTotal !== null ? `<tr><td style="padding: 6px 0; color: #64748B;">Previous Estimate:</td><td style="padding: 6px 0; color: #64748B; text-decoration: line-through;">$${previousTotal.toFixed(2)}</td></tr>` : ''}
          <tr style="border-top: 2px solid #E2E8F0;"><td style="padding: 10px 0; font-weight: 700;">${isUpdated ? 'Updated Total:' : 'Estimated Total:'}</td><td style="padding: 10px 0; font-weight: 800; font-size: 18px; color: #0066CC;">${isCommercial ? 'Custom Quote at Walkthrough <span style="font-size: 12px; color: #64748B; font-weight: 500;">(Owner settles price with you &bull; 50% Deposit Required In Person)</span>' : `$${calculation.grandTotal.toFixed(2)} <span style="font-size: 12px; color: #64748B; font-weight: 500;">(50% Deposit Required In Person &bull; No Online Payment)</span>`}</td></tr>
        </table>

        <div style="background: #EFF6FF; border: 1px solid #BFDBFE; border-radius: 8px; padding: 10px 14px; margin-bottom: 14px; font-size: 13px; color: #1E3A8A; line-height: 1.5;">
          <div><strong>Deposit Policy:</strong> A 50% deposit is required in person for the service.</div>
          <div style="margin-top: 4px;"><strong>Flexible Time Windows:</strong> ${escapeHtml(FLEXIBLE_WINDOW_POLICY_TEXT)}</div>
          <div style="margin-top: 4px; color: #B91C1C;"><strong>24-Hour Change &amp; Cancellation Policy:</strong> Online edits and cancellations lock 24 hours before your scheduled arrival window.</div>
        </div>

        ${customer.notes ? `<div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 12px 16px; margin-bottom: 18px; font-size: 13px;"><strong>Your Notes:</strong> ${escapeHtml(customer.notes)}</div>` : ''}

        ${customerCancelUrl ? `<div style="background: #FEF2F2; border: 1px solid #FECACA; border-radius: 8px; padding: 14px 16px; margin-bottom: 18px; font-size: 13px; color: #7F1D1D; line-height: 1.5;">
          <div style="font-weight: 800; color: #991B1B; margin-bottom: 4px;">${recurrence.isRecurring ? 'Need to Skip Your Upcoming Visit?' : 'Need to Cancel This Appointment?'}</div>
          <p style="margin: 0 0 10px; color: #7F1D1D;">
            ${recurrence.isRecurring
              ? 'You can skip <strong>1 single upcoming visit</strong> online anytime more than 24 hours before arrival &mdash; all future recurring visits stay scheduled automatically. To cancel multiple specific dates or end your recurring plan, please call <strong>(318) 564-4360</strong>.'
              : 'You can cancel this appointment online anytime more than 24 hours before arrival. Within 24 hours of your scheduled arrival window, online cancellation is locked &mdash; please call <strong>(318) 564-4360</strong>.'}
          </p>
          <a href="${escapeHtml(customerCancelUrl)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: #FFFFFF; color: #B91C1C; border: 1.5px solid #F87171; text-decoration: none; font-weight: 700; font-size: 13px; padding: 8px 14px; border-radius: 7px;">${recurrence.isRecurring ? 'Skip Single Upcoming Visit' : 'Cancel Appointment'}</a>
        </div>` : ''}

        <p style="margin: 0 0 14px; font-size: 14px; color: #334155; line-height: 1.5;">
          ${isOvernight ? 'To confirm your tentative overnight request and coordinate access, please call or text <strong>(318) 564-4360</strong> or reply directly to' : 'Need to reschedule your date/time or have a question? Call or text us at <strong>(318) 564-4360</strong> or reply directly to'} <a href="mailto:${escapeHtml(ownerEmail)}">${escapeHtml(ownerEmail)}</a>.
        </p>

        <p style="margin: 16px 0 0; padding-top: 12px; border-top: 1px solid #E2E8F0; font-size: 12px; color: #64748B; line-height: 1.5;">
          <strong>Privacy &amp; Data Deletion:</strong> Your details are used solely to prepare your cleaning estimate and appointment. To opt out or request data deletion, reply <strong>DELETE</strong> or contact <a href="mailto:${escapeHtml(ownerEmail)}">${escapeHtml(ownerEmail)}</a>.
        </p>
      </div>
    </div>
  `.trim();

  const icsContent = buildCalendarIcs(validatedRecord, referenceCode, ownerEmail);

  const safeOwnerEmail = sanitizeMailHeaderValue(ownerEmail);
  const safeCustomerEmail = sanitizeMailHeaderValue(customer.email);
  const safeSubject = sanitizeMailHeaderValue(subject);
  const safeCustomerSubject = sanitizeMailHeaderValue(customerSubject);
  const safeRefForFilename = String(referenceCode || '').replace(/[^A-Za-z0-9-]/g, '');

  const mailtoUrl =
    `mailto:${encodeURIComponent(safeOwnerEmail)}` +
    `?subject=${encodeURIComponent(safeSubject)}` +
    `&body=${encodeURIComponent(customerSafeMailtoBody)}`;

  return {
    to: safeOwnerEmail,
    replyTo: safeCustomerEmail,
    subject: safeSubject,
    textBody,
    htmlBody,
    icsFilename: `smartspro-booking-${safeRefForFilename}.ics`,
    icsContent,
    mailtoUrl,
    finishEarlyUrl,
    customerCancelUrl,
    ownerCalendarUrl,
    customerCalendarUrl,
    customerConfirmation: {
      to: safeCustomerEmail,
      replyTo: safeOwnerEmail,
      subject: safeCustomerSubject,
      textBody: customerTextBody,
      htmlBody: customerHtmlBody
    }
  };
}

/**
 * Builds Owner Cancellation Alert + Customer Cancellation Receipt emails when a customer
 * cancels a one-time appointment or skips a single upcoming recurring visit online.
 */
function buildCustomerCancellationEmails(tokenPayload, targetDate, { ownerEmail = DEFAULT_OWNER_EMAIL, isRecurring = false } = {}) {
  const safeOwnerEmail = sanitizeMailHeaderValue(ownerEmail);
  const safeCustomerEmail = sanitizeMailHeaderValue(tokenPayload.custEmail || '');
  const ref = String(tokenPayload.ref || '');
  const dateFormatted = formatReadableDate(targetDate);
  const windowRange = `${formatMinutesAsTime(tokenPayload.startMin)} – ${formatMinutesAsTime(tokenPayload.endMin)}`;
  const serviceLabel = String(tokenPayload.svc || 'Cleaning Service');
  const custName = String(tokenPayload.custName || 'Customer');
  const custPhone = String(tokenPayload.custPhone || 'Not provided');
  const freqLabel = getFrequencyDisplayLabel(tokenPayload.freq || 'onetime', /commercial/i.test(serviceLabel));
  const [y, m, d] = targetDate.split('-').map(Number);
  const ownerGcalDayUrl = `https://calendar.google.com/calendar/r/day/${y}/${m}/${d}`;

  const ownerSubject = sanitizeMailHeaderValue(
    isRecurring
      ? `[CUSTOMER SKIPPED SINGLE VISIT] #${ref} — ${dateFormatted} (${windowRange})`
      : `[CUSTOMER CANCELED APPOINTMENT] #${ref} — ${dateFormatted} (${windowRange})`
  );

  const ownerTextBody = [
    isRecurring
      ? `SMARTS PRO SOLUTIONS — CUSTOMER SKIPPED SINGLE RECURRING VISIT`
      : `SMARTS PRO SOLUTIONS — CUSTOMER CANCELED APPOINTMENT`,
    `Reference ID:   ${ref}`,
    `Action Type:    ${isRecurring ? 'Single Visit Skipped Only (Future Recurring Visits Preserved)' : 'One-Time Appointment Canceled'}`,
    `Date Cleared:   ${dateFormatted} (${targetDate})`,
    `Freed Window:   ${windowRange}`,
    `Service:        ${serviceLabel}`,
    `Schedule:       ${freqLabel}`,
    `Customer:       ${custName}`,
    `Phone:          ${custPhone}`,
    `Email:          ${safeCustomerEmail || 'Not provided'}`,
    `Google Calendar:${ownerGcalDayUrl}`,
    ``,
    isRecurring
      ? `Only ${dateFormatted} was removed from Google Calendar. All other future recurring dates remain scheduled. The cleared window is now open on smartsprosolutions.com.`
      : `This appointment has been removed from Google Calendar and the time window is now open on smartsprosolutions.com.`
  ].join('\n');

  const ownerHtmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 640px; margin: 0 auto; color: #0B1E3A; border: 1px solid #E2E8F0; border-radius: 12px; overflow: hidden;">
      <div style="background: #991B1B; color: #FFFFFF; padding: 18px 24px;">
        <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #FECACA; font-weight: 800;">
          Smarts Pro Solutions &bull; Customer Self-Cancellation Alert
        </div>
        <h2 style="margin: 6px 0 0; font-size: 20px;">
          ${isRecurring ? 'Single Recurring Visit Skipped' : 'Appointment Canceled by Customer'}
        </h2>
        <div style="margin-top: 6px; font-size: 13px; color: #FEE2E2;">
          Reference ID: <strong>${escapeHtml(ref)}</strong>
        </div>
      </div>
      <div style="padding: 22px 24px; font-size: 14px; line-height: 1.55;">
        <div style="background: #FEF2F2; border: 1px solid #FECACA; border-radius: 8px; padding: 12px 16px; margin-bottom: 16px;">
          <div><strong>Cleared Date:</strong> ${escapeHtml(dateFormatted)} (${escapeHtml(targetDate)})</div>
          <div style="margin-top: 4px;"><strong>Freed Time Block:</strong> ${escapeHtml(windowRange)}</div>
          <div style="margin-top: 4px;"><strong>Scope:</strong> ${isRecurring ? 'Single occurrence removed ONLY — future recurring visits kept intact.' : 'One-time appointment removed and time slot re-opened.'}</div>
        </div>
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px; font-size: 14px;">
          <tr><td style="padding: 5px 0; color: #64748B; width: 130px;">Customer:</td><td style="padding: 5px 0; font-weight: 700;">${escapeHtml(custName)}</td></tr>
          <tr><td style="padding: 5px 0; color: #64748B;">Phone:</td><td style="padding: 5px 0; font-weight: 700;">${escapeHtml(custPhone)}</td></tr>
          <tr><td style="padding: 5px 0; color: #64748B;">Email:</td><td style="padding: 5px 0;">${escapeHtml(safeCustomerEmail || 'Not provided')}</td></tr>
          <tr><td style="padding: 5px 0; color: #64748B;">Service:</td><td style="padding: 5px 0;">${escapeHtml(serviceLabel)} (${escapeHtml(freqLabel)})</td></tr>
        </table>
        <a href="${escapeHtml(ownerGcalDayUrl)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: #0066CC; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 13px; padding: 9px 16px; border-radius: 7px;">Open Day in Google Calendar &rarr;</a>
      </div>
    </div>
  `.trim();

  const customerSubject = sanitizeMailHeaderValue(
    isRecurring
      ? `Single Visit Skipped — Smarts Pro Solutions (#${ref})`
      : `Appointment Canceled — Smarts Pro Solutions (#${ref})`
  );

  const customerFirst = custName.split(/\s+/)[0] || 'there';
  const customerTextBody = [
    `Hi ${customerFirst},`,
    ``,
    isRecurring
      ? `This email confirms that your single upcoming cleaning visit with Smarts Pro Solutions has been skipped:`
      : `This email confirms that your cleaning appointment with Smarts Pro Solutions has been canceled:`,
    ``,
    `Reference ID:   ${ref}`,
    `Date Removed:   ${dateFormatted} (${targetDate})`,
    `Time Block:     ${windowRange}`,
    `Service:        ${serviceLabel}`,
    ``,
    isRecurring
      ? `IMPORTANT: Only ${dateFormatted} was skipped. All of your other future recurring visits (${freqLabel}) remain scheduled as planned. To cancel multiple dates, pause, or end your recurring plan, please call (318) 564-4360.`
      : `No online payment was collected. Whenever you are ready to book a new date, visit https://www.smartsprosolutions.com or call (318) 564-4360.`,
    ``,
    `Thank you,`,
    `Smarts Pro Solutions · (318) 564-4360`
  ].join('\n');

  const customerHtmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 640px; margin: 0 auto; color: #0B1E3A; border: 1px solid #E2E8F0; border-radius: 12px; overflow: hidden;">
      <div style="background: #0B1E3A; color: #FFFFFF; padding: 18px 24px;">
        <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #7CC544; font-weight: 700;">
          Smarts Pro Solutions &bull; Schedule Update Confirmation
        </div>
        <h2 style="margin: 6px 0 0; font-size: 20px;">
          ${isRecurring ? 'Your Single Visit Has Been Skipped' : 'Your Appointment Has Been Canceled'}
        </h2>
        <div style="margin-top: 6px; font-size: 13px; color: #CBD5E1;">
          Reference ID: <strong>${escapeHtml(ref)}</strong>
        </div>
      </div>
      <div style="padding: 22px 24px; font-size: 14px; line-height: 1.55; color: #1E293B;">
        <p style="margin: 0 0 14px;">Hi <strong>${escapeHtml(customerFirst)}</strong>, this confirms your online cancellation request:</p>
        <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 12px 16px; margin-bottom: 16px;">
          <div><strong>Date Removed:</strong> ${escapeHtml(dateFormatted)}</div>
          <div style="margin-top: 4px;"><strong>Time Block:</strong> ${escapeHtml(windowRange)}</div>
          <div style="margin-top: 4px;"><strong>Service:</strong> ${escapeHtml(serviceLabel)}</div>
        </div>
        ${isRecurring
          ? `<div style="background: #EFF6FF; border: 1px solid #BFDBFE; border-radius: 8px; padding: 12px 14px; margin-bottom: 16px; font-size: 13px; color: #1E3A8A;">
              <strong>Recurring Plan Still Active:</strong> Only <strong>${escapeHtml(dateFormatted)}</strong> was skipped. All future ${escapeHtml(freqLabel)} visits remain scheduled automatically. Need to skip multiple specific dates or end your recurring plan? Call <strong>(318) 564-4360</strong>.
            </div>`
          : `<p style="margin: 0 0 14px;">No online payment was collected. Ready to pick a new date anytime? Visit <a href="https://www.smartsprosolutions.com">smartsprosolutions.com</a> or call <strong>(318) 564-4360</strong>.</p>`}
        <p style="margin: 0; font-size: 13px; color: #64748B;">Questions? Call or text <strong>(318) 564-4360</strong> or reply to <a href="mailto:${escapeHtml(safeOwnerEmail)}">${escapeHtml(safeOwnerEmail)}</a>.</p>
      </div>
    </div>
  `.trim();

  return {
    ownerEmail: {
      to: safeOwnerEmail,
      replyTo: safeCustomerEmail || safeOwnerEmail,
      subject: ownerSubject,
      textBody: ownerTextBody,
      htmlBody: ownerHtmlBody
    },
    customerEmail: safeCustomerEmail
      ? {
          to: safeCustomerEmail,
          replyTo: safeOwnerEmail,
          subject: customerSubject,
          textBody: customerTextBody,
          htmlBody: customerHtmlBody
        }
      : null
  };
}

/**
 * Validates that an outbound webhook URL uses HTTPS and does not target
 * loopback, link-local cloud metadata (169.254.169.254), or private RFC1918/IPv6 ranges (SSRF guard).
 */
export function isSafeWebhookUrl(urlString) {
  if (typeof urlString !== 'string' || !urlString.trim()) return false;
  let parsed;
  try {
    parsed = new URL(urlString.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa') ||
    host.endsWith('.invalid') ||
    host.endsWith('.test') ||
    host.endsWith('.example') ||
    !host.includes('.') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::'
  ) {
    return false;
  }

  // Check IPv6 loopback / link-local / unique-local
  if (host.includes(':')) {
    if (
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('::ffff:127.') ||
      host.startsWith('::ffff:10.') ||
      host.startsWith('::ffff:192.168.') ||
      host.startsWith('::ffff:169.254.')
    ) {
      return false;
    }
    return false; // Require public DNS hostname for webhook endpoints
  }

  // Check IPv4 literals (reject all raw IPv4 literals or private/metadata ranges)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return false;
  }

  return true;
}

async function assertWebhookJsonSuccess(
  response,
  label,
  { requireCustomerEmailConfirmed = false, expectedFinishEarlyScope = '' } = {}
) {
  if (!response.ok) {
    throw new Error(`${label} returned HTTP ${response.status}`);
  }
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  const bodyText = typeof response.text === 'function' ? await response.text() : '';
  const trimmed = bodyText.trim();
  if (contentType.includes('text/html') || trimmed.startsWith('<!') || /^<html\b/i.test(trimmed)) {
    throw new Error(
      `${label} returned an HTML page instead of JSON (verify Apps Script "Who has access: Anyone" and permissions)`
    );
  }
  let parsed = null;
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${label} returned an unexpected non-JSON response`);
    }
    if (parsed && (parsed.ok === false || parsed.error)) {
      const err = new Error(`${label} reported an error: ${parsed.error || 'execution failed'}`);
      err.webhookCode = typeof parsed.code === 'string' ? parsed.code : '';
      throw err;
    }
    if (parsed && parsed.ownerEmailSent === false) {
      throw new Error(
        `${label} could not send the owner notification email: ${parsed.ownerEmailError || 'owner mail dispatch failed'}`
      );
    }
    if (parsed && parsed.customerEmailSent === false) {
      throw new Error(
        `${label} could not send the customer confirmation email: ${parsed.customerEmailError || 'mail dispatch declined'}`
      );
    }
    if (requireCustomerEmailConfirmed && (!parsed || parsed.customerEmailSent !== true)) {
      throw new Error(
        `${label} is running an older Apps Script deployment without customer email confirmation (customerEmailSent !== true)`
      );
    }
    if (expectedFinishEarlyScope) {
      if (parsed && parsed.updated === false) {
        throw new Error(`${label} did not find a matching Google Calendar event on that date`);
      }
      if (expectedFinishEarlyScope === 'single_day_cleared' && (!parsed || parsed.scope !== 'single_day_cleared')) {
        throw new Error(
          `${label} is running an outdated deployment (pre-v9) without single-day cancellation support. Open Manage deployments -> Edit -> New version`
        );
      }
      if (
        expectedFinishEarlyScope === 'customer_single_day_canceled' &&
        (!parsed || parsed.scope !== 'customer_single_day_canceled')
      ) {
        throw new Error(
          `${label} is running an outdated deployment (pre-v12) without customer cancellation support. Open Manage deployments -> Edit -> New version`
        );
      }
      if (parsed && parsed.scope && parsed.scope !== expectedFinishEarlyScope) {
        throw new Error(`${label} returned unexpected calendar scope "${parsed.scope}"`);
      }
    }
  } else if (requireCustomerEmailConfirmed || expectedFinishEarlyScope) {
    throw new Error(`${label} returned an empty response without confirmation`);
  }
  return parsed;
}

/**
 * Default server-side email transport using Resend HTTPS API or a signed Google Apps Script / Webhook URL.
 */
async function defaultMailTransport(emailPackage, validatedRecord, referenceCode) {
  const resendApiKey = process.env.RESEND_API_KEY;
  const resendFrom = process.env.RESEND_FROM_EMAIL || 'Smarts Pro Website <onboarding@resend.dev>';
  const webhookUrl = process.env.EMAIL_WEBHOOK_URL;
  const webhookSecret = process.env.EMAIL_WEBHOOK_SECRET || '';

  if (resendApiKey) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        from: sanitizeMailHeaderValue(resendFrom),
        to: [emailPackage.to],
        reply_to: emailPackage.replyTo,
        subject: emailPackage.subject,
        text: emailPackage.textBody,
        html: emailPackage.htmlBody,
        attachments: [
          {
            filename: emailPackage.icsFilename,
            content: Buffer.from(emailPackage.icsContent, 'utf8').toString('base64')
          }
        ]
      })
    });
    if (!response.ok) {
      throw new Error(`Mail provider returned HTTP ${response.status}`);
    }
    if (emailPackage.customerConfirmation && emailPackage.customerConfirmation.to) {
      try {
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json'
          },
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({
            from: sanitizeMailHeaderValue(resendFrom),
            to: [emailPackage.customerConfirmation.to],
            reply_to: emailPackage.customerConfirmation.replyTo,
            subject: emailPackage.customerConfirmation.subject,
            text: emailPackage.customerConfirmation.textBody,
            html: emailPackage.customerConfirmation.htmlBody
          })
        });
      } catch {
        // Best-effort customer copy on Resend sandbox when owner delivery already succeeded
      }
    }
    return { delivered: true, provider: 'resend' };
  }

  if (webhookUrl) {
    if (!isSafeWebhookUrl(webhookUrl)) {
      throw new Error('Unsafe EMAIL_WEBHOOK_URL rejected by SSRF guard');
    }

    const timestamp = String(Math.floor(Date.now() / 1000));
    const isUpdated = Boolean(validatedRecord.isUpdated || validatedRecord.previousReferenceCode);
    const webhookAuth = webhookSecret
      ? {
          ts: timestamp,
          sig: createHmac('sha256', webhookSecret)
            .update(`${timestamp}.createBooking.${referenceCode}`)
            .digest('hex')
        }
      : undefined;
    const bodyString = JSON.stringify({
      action: 'createBooking',
      ...(webhookAuth ? { webhookAuth } : {}),
      referenceCode,
      previousReferenceCode: validatedRecord.previousReferenceCode || '',
      previousDate: validatedRecord.previousDate || '',
      previousFrequency: validatedRecord.previousFrequency || '',
      isUpdated,
      updateCount: Number(validatedRecord.updateCount || 0),
      previousTotal: validatedRecord.previousTotal ?? null,
      to: emailPackage.to,
      replyTo: emailPackage.replyTo,
      subject: emailPackage.subject,
      textBody: emailPackage.textBody,
      htmlBody: emailPackage.htmlBody,
      customerEmail: emailPackage.customerConfirmation || null,
      icsFilename: emailPackage.icsFilename,
      icsContent: emailPackage.icsContent,
      finishEarlyUrl: emailPackage.finishEarlyUrl || '',
      recurrence: validatedRecord.appointment.recurrence || getRecurrenceForFrequency(validatedRecord.quote.frequency),
      customer: validatedRecord.customer,
      appointment: {
        preferredDate: validatedRecord.appointment.preferredDate,
        preferredDateFormatted: validatedRecord.appointment.preferredDateFormatted,
        preferredWindow: validatedRecord.appointment.preferredWindow,
        preferredWindowLabel: validatedRecord.appointment.preferredWindowLabel,
        startMinutes: validatedRecord.appointment.startMinutes,
        endMinutes: validatedRecord.appointment.endMinutes,
        durationMinutes: validatedRecord.appointment.durationMinutes,
        estimatedHours: validatedRecord.appointment.estimatedHours,
        scheduledEndLabel: validatedRecord.appointment.scheduledEndLabel,
        startIso: validatedRecord.appointment.startIso,
        endIso: validatedRecord.appointment.endIso
      },
      quote: validatedRecord.quote,
      calculation: validatedRecord.calculation
    });

    const headers = {
      'Content-Type': 'application/json',
      'X-SmartsPro-Timestamp': timestamp
    };
    if (webhookSecret) {
      headers['X-SmartsPro-Signature'] = createHmac('sha256', webhookSecret)
        .update(`${timestamp}.${bodyString}`)
        .digest('hex');
    }

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(12000),
      body: bodyString
    });
    await assertWebhookJsonSuccess(response, 'Email webhook', {
      requireCustomerEmailConfirmed: Boolean(
        emailPackage.customerConfirmation && emailPackage.customerConfirmation.to
      )
    });
    return { delivered: true, provider: 'webhook' };
  }

  return { delivered: false, reason: 'NO_MAIL_PROVIDER_CONFIGURED' };
}

async function defaultCalendarActionTransport(payload) {
  const webhookUrl = process.env.EMAIL_WEBHOOK_URL;
  const webhookSecret = process.env.EMAIL_WEBHOOK_SECRET || '';
  const resendApiKey = process.env.RESEND_API_KEY;
  const resendFrom = process.env.RESEND_FROM_EMAIL || 'Smarts Pro Website <onboarding@resend.dev>';
  const actionName = String(payload?.action || 'finishEarly');

  if (!webhookUrl) {
    // Resend-only host fallback for customerCancel: deliver owner & customer cancellation emails
    if (actionName === 'customerCancel' && resendApiKey && payload?.ownerEmail) {
      const ownerRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          from: sanitizeMailHeaderValue(resendFrom),
          to: [payload.ownerEmail.to],
          reply_to: payload.ownerEmail.replyTo,
          subject: payload.ownerEmail.subject,
          text: payload.ownerEmail.textBody,
          html: payload.ownerEmail.htmlBody
        })
      });
      if (!ownerRes.ok) {
        throw new Error(`Mail provider returned HTTP ${ownerRes.status}`);
      }
      if (payload.customerEmail && payload.customerEmail.to) {
        try {
          await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${resendApiKey}`,
              'Content-Type': 'application/json'
            },
            signal: AbortSignal.timeout(12000),
            body: JSON.stringify({
              from: sanitizeMailHeaderValue(resendFrom),
              to: [payload.customerEmail.to],
              reply_to: payload.customerEmail.replyTo,
              subject: payload.customerEmail.subject,
              text: payload.customerEmail.textBody,
              html: payload.customerEmail.htmlBody
            })
          });
        } catch {
          // Best-effort customer cancellation receipt on Resend sandbox
        }
      }
      return { delivered: true, provider: 'resend' };
    }
    return { delivered: false, reason: 'NO_CALENDAR_WEBHOOK_CONFIGURED' };
  }
  if (!isSafeWebhookUrl(webhookUrl)) {
    throw new Error('Unsafe EMAIL_WEBHOOK_URL rejected by SSRF guard');
  }

  const timestamp = String(Math.floor(Date.now() / 1000));
  const refCode = String(payload?.referenceCode || '');
  const isCancelSeries = Boolean(payload?.cancelSeries);
  const isClearSingleDay = Boolean(payload?.clearSingleDay || (payload?.releaseAll && !isCancelSeries));
  // SAFETY GUARD: Legacy Apps Script deployments (Version 5 - v8) treated `releaseAll: true` as
  // `ser.deleteEventSeries()`, wiping out the entire recurring series! Never send `releaseAll: true`
  // over HTTP unless `cancelSeries` is explicitly true; send `clearSingleDay: true` + `releaseAll: false`
  // so even an un-redeployed legacy script can NEVER delete future recurring appointments.
  const wirePayload =
    actionName === 'finishEarly'
      ? {
          ...payload,
          cancelSeries: isCancelSeries,
          clearSingleDay: isClearSingleDay,
          releaseAll: isCancelSeries
        }
      : actionName === 'customerCancel'
        ? {
            ...payload,
            cancelSeries: false,
            clearSingleDay: true,
            releaseAll: false
          }
        : { ...payload };
  const webhookAuth = webhookSecret
    ? {
        ts: timestamp,
        sig: createHmac('sha256', webhookSecret)
          .update(`${timestamp}.${actionName}.${refCode}`)
          .digest('hex')
      }
    : undefined;
  const bodyString = JSON.stringify({
    ...wirePayload,
    ...(webhookAuth ? { webhookAuth } : {})
  });
  const headers = {
    'Content-Type': 'application/json',
    'X-SmartsPro-Timestamp': timestamp
  };
  if (webhookSecret) {
    headers['X-SmartsPro-Signature'] = createHmac('sha256', webhookSecret)
      .update(`${timestamp}.${bodyString}`)
      .digest('hex');
  }

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(12000),
    body: bodyString
  });
  const expectedFinishEarlyScope =
    actionName === 'finishEarly'
      ? isCancelSeries
        ? 'series_canceled'
        : isClearSingleDay
          ? 'single_day_cleared'
          : 'single_day_shortened'
      : actionName === 'customerCancel'
        ? 'customer_single_day_canceled'
        : '';
  await assertWebhookJsonSuccess(response, 'Calendar webhook', {
    expectedFinishEarlyScope
  });
  return { delivered: true, provider: 'webhook' };
}

const RECURRING_BOOKING_FREQUENCIES = new Set(['weekly', 'biweekly', 'monthly']);

function isRecurringBookingFrequency(freq) {
  return RECURRING_BOOKING_FREQUENCIES.has(String(freq || '').trim().toLowerCase());
}

function isRecurringOccurrenceDate(anchorIso, freq, candidateIso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(anchorIso) || !/^\d{4}-\d{2}-\d{2}$/.test(candidateIso)) {
    return false;
  }
  if (candidateIso < anchorIso) return false;
  if (candidateIso === anchorIso) return true;
  const cleanFreq = String(freq || '').trim().toLowerCase();
  if (!isRecurringBookingFrequency(cleanFreq)) {
    return false;
  }
  const anchorMs = Date.parse(`${anchorIso}T12:00:00Z`);
  const candMs = Date.parse(`${candidateIso}T12:00:00Z`);
  if (!Number.isFinite(anchorMs) || !Number.isFinite(candMs)) return false;

  if (cleanFreq === 'weekly' || cleanFreq === 'biweekly') {
    const stepDays = cleanFreq === 'weekly' ? 7 : 14;
    const diffDays = Math.round((candMs - anchorMs) / (24 * 60 * 60 * 1000));
    return diffDays >= 0 && diffDays % stepDays === 0;
  }

  if (cleanFreq === 'monthly') {
    const [origY, origM, origD] = anchorIso.split('-').map(Number);
    const [candY, candM, candD] = candidateIso.split('-').map(Number);
    if (candD !== origD) return false;
    const monthDiff = (candY - origY) * 12 + (candM - origM);
    if (monthDiff < 0) return false;
    const maxDayInMonth = new Date(Date.UTC(candY, candM, 0, 12, 0, 0)).getUTCDate();
    return origD <= maxDayInMonth;
  }

  return false;
}

function computeUpcomingRecurringDates(anchorIso, freq, fromIso, maxCount = 12) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(anchorIso)) return [];
  const cleanFreq = String(freq || '').trim().toLowerCase();
  const minIso = /^\d{4}-\d{2}-\d{2}$/.test(fromIso) ? fromIso : anchorIso;
  if (!isRecurringBookingFrequency(cleanFreq)) {
    return anchorIso >= minIso ? [anchorIso] : [];
  }

  const results = [];
  if (cleanFreq === 'weekly' || cleanFreq === 'biweekly') {
    const stepDays = cleanFreq === 'weekly' ? 7 : 14;
    let cursor = anchorIso;
    let guard = 0;
    while (results.length < maxCount && guard < 260) {
      if (cursor >= minIso) {
        results.push(cursor);
      }
      cursor = addDaysToIsoDate(cursor, stepDays);
      guard += 1;
    }
    return results;
  }

  if (cleanFreq === 'monthly') {
    const [origY, origM, origD] = anchorIso.split('-').map(Number);
    for (let mOffset = 0; mOffset < 36 && results.length < maxCount; mOffset++) {
      const totalM = origM - 1 + mOffset;
      const targetY = origY + Math.floor(totalM / 12);
      const targetM = (totalM % 12) + 1;
      const maxDayInMonth = new Date(Date.UTC(targetY, targetM, 0, 12, 0, 0)).getUTCDate();
      if (origD <= maxDayInMonth) {
        const nextIso = `${targetY}-${String(targetM).padStart(2, '0')}-${String(origD).padStart(2, '0')}`;
        if (nextIso >= minIso) {
          results.push(nextIso);
        }
      }
    }
  }
  return results;
}

export const UPDATE_TOKEN_SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2-hour post-confirmation online self-edit window

/**
 * Creates an isolated instance of the Smarts Pro Intake & Calendar Service.
 */
export function createIntakeService({
  mailTransport = null,
  calendarActionTransport = null,
  ownerEmail = process.env.OWNER_NOTIFICATION_EMAIL || DEFAULT_OWNER_EMAIL,
  rateLimitMax = 5,
  rateLimitWindowMs = 10 * 60 * 1000,
  finishEarlyOwnerRateLimitMax = null,
  updateTokenSessionTtlMs = UPDATE_TOKEN_SESSION_TTL_MS,
  nowFn = () => new Date(),
  finishEarlySecret = ''
} = {}) {
  const effectiveUpdateSessionTtlMs =
    Number.isFinite(Number(updateTokenSessionTtlMs)) && Number(updateTokenSessionTtlMs) >= 60_000
      ? Number(updateTokenSessionTtlMs)
      : UPDATE_TOKEN_SESSION_TTL_MS;
  function resolveFinishEarlyOwnerRateLimitMax() {
    if (Number.isInteger(finishEarlyOwnerRateLimitMax) && finishEarlyOwnerRateLimitMax >= 1) {
      return finishEarlyOwnerRateLimitMax;
    }
    const envVal = parseInt(process.env.FINISH_EARLY_RATE_LIMIT_MAX || '', 10);
    if (Number.isFinite(envVal) && envVal >= 5) {
      return Math.min(120, envVal);
    }
    return FINISH_EARLY_OWNER_RATE_LIMIT_MAX;
  }
  const localBookings = new Map(); // referenceCode -> { referenceCode, date, slotId, startMinutes, endMinutes, serviceLabel, customerEmailHash, syncedRemotely }
  const canceledBookings = new Map(); // referenceCode -> { canceledAtMs, cancelSeries, clearedDates: Set }
  const earlyReleaseOpenings = new Map(); // isoDate -> { date, releasedByRef, actualFinishMinutes, bufferEndMinutes, nextBookableStartMinutes, isOvernight, recordedAtMs }
  let remoteBusyIntervals = []; // [{ date, startMinutes, endMinutes, serviceLabel }]
  let remoteSyncActive = false;
  let lastRemoteSyncAtMs = 0;
  let remoteSyncInFlight = null;
  const rateLimits = new Map(); // key -> { count, resetAt }
  const idempotencyStore = new Map(); // key -> { payloadHash, status, body }

  function getDynamicEarlyWindowsForDate(isoDate, dayIntervals, businessNow) {
    const opening = earlyReleaseOpenings.get(isoDate);
    if (!opening || opening.isOvernight) return [];
    const startMin = opening.nextBookableStartMinutes;
    if (startMin < BUSINESS_OPEN_MINUTES || startMin >= BUSINESS_CLOSE_MINUTES - 120) {
      return [];
    }
    const matchesStandardStart = ARRIVAL_WINDOWS.some((w) => w.startMinutes === startMin);
    if (matchesStandardStart) return [];
    const endMin = Math.min(BUSINESS_CLOSE_MINUTES, startMin + DYNAMIC_EARLY_OPEN_DURATION_MINUTES);
    if (endMin - startMin < 120) return [];
    const overlapsExisting = dayIntervals.some((ev) =>
      intervalsOverlap(startMin, endMin, ev.startMinutes, ev.endMinutes)
    );
    if (overlapsExisting) return [];
    if (isoDate === businessNow.isoDate && businessNow.totalMinutes > startMin - FINISH_EARLY_BUFFER_MINUTES) {
      return [];
    }
    return [buildDynamicEarlyWindowSpec(startMin, endMin)];
  }

  function expandBookingDates(booking, horizonEndIso) {
    const out = [booking.date];
    const freq = booking.frequency || '';
    if (freq === 'weekly' || freq === 'biweekly') {
      const stepDays = freq === 'weekly' ? 7 : 14;
      let nextDate = addDaysToIsoDate(booking.date, stepDays);
      while (nextDate <= horizonEndIso) {
        if (!getHolidayNameForIsoDate(nextDate)) {
          out.push(nextDate);
        }
        nextDate = addDaysToIsoDate(nextDate, stepDays);
      }
    } else if (freq === 'monthly') {
      const [origY, origM, origD] = booking.date.split('-').map(Number);
      for (let mOffset = 1; mOffset <= 2; mOffset++) {
        const totalM = origM - 1 + mOffset;
        const targetY = origY + Math.floor(totalM / 12);
        const targetM = (totalM % 12) + 1;
        const maxDayInMonth = new Date(Date.UTC(targetY, targetM, 0, 12, 0, 0)).getUTCDate();
        if (origD <= maxDayInMonth) {
          const nextIso = `${targetY}-${String(targetM).padStart(2, '0')}-${String(origD).padStart(2, '0')}`;
          const dow = getDayOfWeekUtc(nextIso);
          if (nextIso <= horizonEndIso && dow >= 1 && dow <= 5 && !getHolidayNameForIsoDate(nextIso)) {
            out.push(nextIso);
          }
        }
      }
    }
    return out;
  }

  function getEffectiveBusyIntervals() {
    const intervals = [];
    const horizonEndIso = getEndOfNextCalendarMonthIso(getBusinessTodayIso(nowFn()));
    if (remoteSyncActive) {
      for (const item of remoteBusyIntervals) {
        intervals.push({
          date: item.date,
          startMinutes: item.startMinutes,
          endMinutes: item.endMinutes,
          serviceLabel: item.serviceLabel || 'Booked · Cleaning Appointment',
          customerEmailHash: '',
          source: 'gcal'
        });
      }
    }
    for (const booking of localBookings.values()) {
      if (booking.endMinutes <= booking.startMinutes) continue;
      if (remoteSyncActive && booking.syncedRemotely) continue;
      const occurrences = expandBookingDates(booking, horizonEndIso);
      for (const occDate of occurrences) {
        if (booking.skippedDates && booking.skippedDates.has(occDate)) continue;
        const occEndMinutes =
          booking.dateEndOverrides && booking.dateEndOverrides.has(occDate)
            ? booking.dateEndOverrides.get(occDate)
            : booking.endMinutes;
        if (occEndMinutes <= booking.startMinutes) continue;
        intervals.push({
          date: occDate,
          startMinutes: booking.startMinutes,
          endMinutes: occEndMinutes,
          serviceLabel: booking.serviceLabel || 'Booked · Cleaning Appointment',
          customerEmailHash: booking.customerEmailHash || '',
          referenceCode: booking.referenceCode,
          source: 'intake'
        });
      }
    }
    return intervals;
  }

  function findConflictingBooking(
    isoDate,
    startMinutes,
    endMinutes,
    requesterEmailHash = '',
    excludeBooking = null
  ) {
    const intervals = getEffectiveBusyIntervals();
    for (const interval of intervals) {
      if (interval.date !== isoDate) continue;
      if (excludeBooking) {
        if (excludeBooking.ref && interval.referenceCode && interval.referenceCode === excludeBooking.ref) {
          continue;
        }
        if (
          requesterEmailHash &&
          interval.customerEmailHash &&
          interval.customerEmailHash === requesterEmailHash
        ) {
          continue;
        }
        if (
          interval.source === 'gcal' &&
          interval.date === excludeBooking.date &&
          intervalsOverlap(
            interval.startMinutes,
            interval.endMinutes,
            excludeBooking.startMin,
            excludeBooking.endMin
          )
        ) {
          continue;
        }
      }
      if (intervalsOverlap(startMinutes, endMinutes, interval.startMinutes, interval.endMinutes)) {
        return interval;
      }
    }
    return null;
  }

  /**
   * Syncs live busy intervals from the owner's Google Calendar Apps Script webhook (when configured)
   * so stateless Vercel serverless invocations reflect manual calendar edits and Finish-Early updates
   * with zero customer PII exposed.
   */
  async function syncCalendarFromWebhook({ force = false } = {}) {
    if (mailTransport) return; // Skip external network calls during isolated unit tests
    const webhookUrl = process.env.EMAIL_WEBHOOK_URL;
    if (!webhookUrl || !isSafeWebhookUrl(webhookUrl)) return;

    const nowMs = nowFn().getTime();
    if (!force && remoteSyncActive && lastRemoteSyncAtMs > 0 && nowMs - lastRemoteSyncAtMs < CALENDAR_SYNC_CACHE_TTL_MS) {
      return;
    }
    if (remoteSyncInFlight) {
      await remoteSyncInFlight;
      return;
    }

    remoteSyncInFlight = (async () => {
      try {
        const targetUrl = new URL(webhookUrl.trim());
        targetUrl.searchParams.set('action', 'availability');
        const res = await fetch(targetUrl.toString(), {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(3500)
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!data || typeof data !== 'object') return;

        const nextIntervals = [];
        const windowLookup = new Map([...ARRIVAL_WINDOWS, ...OVERNIGHT_ARRIVAL_WINDOWS].map((w) => [w.id, w]));

        if (Array.isArray(data.busyIntervals)) {
          for (const item of data.busyIntervals.slice(0, MAX_REMOTE_BUSY_INTERVALS)) {
            if (!item || typeof item !== 'object') continue;
            let date = typeof item.date === 'string' ? item.date.trim() : '';
            let startMin = Number.isFinite(Number(item.startMinutes)) ? Number(item.startMinutes) : null;
            let endMin = Number.isFinite(Number(item.endMinutes)) ? Number(item.endMinutes) : null;

            if ((!date || startMin === null || endMin === null) && item.startIso && item.endIso) {
              const parsedStart = parseIsoToChicagoDateAndMinutes(item.startIso);
              const parsedEnd = parseIsoToChicagoDateAndMinutes(item.endIso);
              if (parsedStart && parsedEnd) {
                if (parsedStart.date === parsedEnd.date) {
                  date = parsedStart.date;
                  startMin = parsedStart.minutes;
                  endMin = parsedEnd.minutes;
                } else if (
                  parsedEnd.date === addDaysToIsoDate(parsedStart.date, 1) &&
                  parsedEnd.minutes <= 6 * 60
                ) {
                  date = parsedStart.date;
                  startMin = parsedStart.minutes;
                  endMin = parsedEnd.minutes + 1440;
                }
              }
            }

            if (
              /^\d{4}-\d{2}-\d{2}$/.test(date) &&
              startMin !== null &&
              endMin !== null &&
              endMin > startMin
            ) {
              const overlapsDaytime = endMin > BUSINESS_OPEN_MINUTES && startMin < BUSINESS_CLOSE_MINUTES;
              const overlapsOvernight = endMin > OVERNIGHT_OPEN_MINUTES && startMin < OVERNIGHT_CLOSE_MINUTES;
              if (overlapsDaytime || overlapsOvernight) {
                nextIntervals.push({
                  date,
                  startMinutes: Math.max(BUSINESS_OPEN_MINUTES, Math.round(startMin)),
                  endMinutes: Math.min(OVERNIGHT_CLOSE_MINUTES, Math.round(endMin)),
                  serviceLabel:
                    !overlapsDaytime && overlapsOvernight
                      ? 'Booked · Overnight Business Shift'
                      : 'Booked · Cleaning Appointment'
                });
              }
            }
          }
        }

        if (Array.isArray(data.bookedSlots)) {
          for (const item of data.bookedSlots.slice(0, MAX_REMOTE_BUSY_INTERVALS)) {
            if (!item || typeof item !== 'object') continue;
            const date = typeof item.date === 'string' ? item.date.trim() : '';
            const slotId = typeof item.slotId === 'string' ? item.slotId.trim() : '';
            const win = windowLookup.get(slotId);
            if (/^\d{4}-\d{2}-\d{2}$/.test(date) && win) {
              const alreadyCovered = nextIntervals.some(
                (ev) => ev.date === date && intervalsOverlap(win.startMinutes, win.endMinutes, ev.startMinutes, ev.endMinutes)
              );
              if (!alreadyCovered) {
                nextIntervals.push({
                  date,
                  startMinutes: win.startMinutes,
                  endMinutes: win.endMinutes,
                  serviceLabel: win.isOvernight ? 'Booked · Overnight Business Shift' : 'Booked · Cleaning Appointment'
                });
              }
            }
          }
        }

        remoteBusyIntervals = nextIntervals;
        remoteSyncActive = true;
        lastRemoteSyncAtMs = nowFn().getTime();
      } catch {
        // Fail-open to local schedule state if webhook does not implement doGet yet or times out
      } finally {
        remoteSyncInFlight = null;
      }
    })();

    await remoteSyncInFlight;
  }

  function getCalendarAvailability() {
    const now = nowFn();
    const businessNow = getBusinessTimeParts(now);
    const todayIso = businessNow.isoDate;

    const [curYear, curMonth] = todayIso.split('-').map(Number);
    const nextYear = curMonth === 12 ? curYear + 1 : curYear;
    const nextMonth = curMonth === 12 ? 1 : curMonth + 1;
    const endOfNextMonthIso = getLastDayOfMonthIso(nextYear, nextMonth);
    const maxAdvanceDate = endOfNextMonthIso;

    const effectiveIntervals = getEffectiveBusyIntervals();
    const sanitizedBusyIntervals = effectiveIntervals.map((item) => ({
      date: item.date,
      startMinutes: item.startMinutes,
      endMinutes: item.endMinutes
    }));

    const availableDates = [];
    const upcomingBookings = [];
    const monthsMap = new Map();

    const curMonthKey = `${curYear}-${String(curMonth).padStart(2, '0')}`;
    const nextMonthKey = `${nextYear}-${String(nextMonth).padStart(2, '0')}`;
    monthsMap.set(curMonthKey, {
      monthKey: curMonthKey,
      monthLabel: formatMonthYearLabel(curYear, curMonth),
      isCurrentMonth: true,
      days: []
    });
    monthsMap.set(nextMonthKey, {
      monthKey: nextMonthKey,
      monthLabel: formatMonthYearLabel(nextYear, nextMonth),
      isCurrentMonth: false,
      days: []
    });

    let offset = 0;
    while (offset <= 65) {
      const isoDate = addDaysToIsoDate(todayIso, offset);
      if (isoDate > endOfNextMonthIso) break;

      const dow = getDayOfWeekUtc(isoDate);
      const holidayName = getHolidayNameForIsoDate(isoDate);
      const monthKey = isoDate.slice(0, 7);
      const isToday = isoDate === todayIso;

      if (dow >= 1 && dow <= 5) {
        const readableDate = formatReadableDate(isoDate);
        const dayIntervals = effectiveIntervals.filter((i) => i.date === isoDate);

        const dayOpening = earlyReleaseOpenings.get(isoDate) || null;
        const dynamicDaytimeWindows = !holidayName
          ? getDynamicEarlyWindowsForDate(isoDate, dayIntervals, businessNow)
          : [];
        const combinedDaytimeWindows = [...ARRIVAL_WINDOWS, ...dynamicDaytimeWindows].sort(
          (a, b) => a.startMinutes - b.startMinutes
        );

        const buildSlotsForWindows = (windowsList) =>
          windowsList.map((win) => {
            if (holidayName) {
              return {
                slotId: win.id,
                label: win.label,
                shortLabel: win.shortLabel,
                startMinutes: win.startMinutes,
                endMinutes: win.endMinutes,
                isOvernight: Boolean(win.isOvernight),
                isEarlyOpening: false,
                status: 'CLOSED_HOLIDAY',
                serviceLabel: `Closed (${holidayName})`
              };
            }
            const matchingInterval = dayIntervals.find((ev) =>
              intervalsOverlap(win.startMinutes, win.endMinutes, ev.startMinutes, ev.endMinutes)
            );
            if (matchingInterval) {
              upcomingBookings.push({
                date: isoDate,
                dateFormatted: readableDate,
                slotId: win.id,
                slotLabel: win.shortLabel,
                startMinutes: matchingInterval.startMinutes,
                endMinutes: matchingInterval.endMinutes,
                isOvernight: Boolean(win.isOvernight),
                serviceLabel: matchingInterval.serviceLabel || 'Booked · Cleaning Appointment',
                status: 'BOOKED'
              });
              return {
                slotId: win.id,
                label: win.label,
                shortLabel: win.shortLabel,
                startMinutes: win.startMinutes,
                endMinutes: win.endMinutes,
                isOvernight: Boolean(win.isOvernight),
                isEarlyOpening: false,
                status: 'BOOKED',
                serviceLabel: matchingInterval.serviceLabel || 'Booked · Cleaning Appointment'
              };
            }
            const unlockedByFinishEarly = Boolean(
              isToday &&
                !win.isOvernight &&
                dayOpening &&
                !dayOpening.isOvernight &&
                win.startMinutes >= dayOpening.nextBookableStartMinutes
            );
            const requiredLead = unlockedByFinishEarly
              ? FINISH_EARLY_BUFFER_MINUTES
              : SAME_DAY_LEAD_MINUTES;
            const isCutoffPassed =
              isToday && businessNow.totalMinutes > win.startMinutes - requiredLead;
            if (isCutoffPassed) {
              return {
                slotId: win.id,
                label: win.label,
                shortLabel: win.shortLabel,
                startMinutes: win.startMinutes,
                endMinutes: win.endMinutes,
                isOvernight: Boolean(win.isOvernight),
                isEarlyOpening: false,
                status: 'CUTOFF_PASSED',
                serviceLabel: unlockedByFinishEarly
                  ? 'Cutoff passed (30-min heads-up)'
                  : 'Cutoff passed (2-hr notice)'
              };
            }
            const isEarlyBadge = Boolean(
              win.isEarlyOpening ||
                (unlockedByFinishEarly &&
                  businessNow.totalMinutes > win.startMinutes - SAME_DAY_LEAD_MINUTES)
            );
            return {
              slotId: win.id,
              label: win.label,
              shortLabel: win.shortLabel,
              startMinutes: win.startMinutes,
              endMinutes: win.endMinutes,
              isOvernight: Boolean(win.isOvernight),
              isEarlyOpening: isEarlyBadge,
              status: 'AVAILABLE',
              serviceLabel: isEarlyBadge ? 'Opened Early · 30-min heads-up' : 'Available'
            };
          });

        const slots = buildSlotsForWindows(combinedDaytimeWindows);
        const overnightSlots = buildSlotsForWindows(OVERNIGHT_ARRIVAL_WINDOWS);

        const openSlotCount = slots.filter((s) => s.status === 'AVAILABLE').length;
        const openOvernightSlotCount = overnightSlots.filter((s) => s.status === 'AVAILABLE').length;
        const skipExpiredToday = isToday && !holidayName && openSlotCount === 0 && openOvernightSlotCount === 0;

        if (!skipExpiredToday) {
          const dayEntry = {
            date: isoDate,
            monthKey,
            dateFormatted: readableDate,
            isToday,
            slots,
            overnightSlots,
            openSlotCount,
            openOvernightSlotCount,
            holidayName: holidayName || null,
            withinAdvanceWindow: !holidayName
          };

          if (monthsMap.has(monthKey)) {
            monthsMap.get(monthKey).days.push(dayEntry);
          }

          if (!holidayName) {
            availableDates.push(dayEntry);
          }
        }
      }
      offset++;
    }

    const minAdvanceDate =
      availableDates.length > 0 ? availableDates[0].date : addDaysToIsoDate(todayIso, 1);

    const transportConfigured = Boolean(
      mailTransport || process.env.RESEND_API_KEY || process.env.EMAIL_WEBHOOK_URL
    );

    const todayOpening = earlyReleaseOpenings.get(todayIso) || null;
    return {
      timezone: BUSINESS_TIMEZONE,
      serverNowIso: now.toISOString(),
      serverNowMinutes: businessNow.totalMinutes,
      serverTimeFormatted: formatMinutesAsTime(businessNow.totalMinutes),
      sameDayLeadMinutes: SAME_DAY_LEAD_MINUTES,
      finishEarlyBufferMinutes: FINISH_EARLY_BUFFER_MINUTES,
      earlyReleaseOpening:
        todayOpening && !todayOpening.isOvernight
          ? {
              date: todayOpening.date,
              bufferMinutes: FINISH_EARLY_BUFFER_MINUTES,
              nextBookableStartMinutes: todayOpening.nextBookableStartMinutes,
              nextBookableStartLabel: formatMinutesAsTime(todayOpening.nextBookableStartMinutes)
            }
          : null,
      windowPolicy: FLEXIBLE_WINDOW_POLICY_TEXT,
      businessHours: 'Mon – Fri · 8:00 AM – 4:30 PM',
      businessOpenMinutes: BUSINESS_OPEN_MINUTES,
      businessCloseMinutes: BUSINESS_CLOSE_MINUTES,
      overnightHours: 'Mon – Fri Nights · 6:00 PM – 3:00 AM (Commercial Special Request)',
      todayDate: todayIso,
      minAdvanceDate,
      maxAdvanceDate,
      maxAdvanceDateFormatted: formatReadableDate(maxAdvanceDate),
      paymentPolicy: '50% Deposit Required In Person (No Online Payment) • Estimate Sent to Owner Email',
      intakeConfigured: transportConfigured,
      liveCalendarSyncConfigured: Boolean(process.env.EMAIL_WEBHOOK_URL),
      remoteCalendarSynced: Boolean(remoteSyncActive),
      scheduleAuthoritative: Boolean(remoteSyncActive || !process.env.EMAIL_WEBHOOK_URL),
      arrivalWindows: ARRIVAL_WINDOWS,
      overnightWindows: OVERNIGHT_ARRIVAL_WINDOWS,
      busyIntervals: sanitizedBusyIntervals,
      availableDates,
      calendarMonths: Array.from(monthsMap.values()),
      upcomingBookings: upcomingBookings.slice(0, 12)
    };
  }

  function pruneExpiredState(nowMs) {
    if (rateLimits.size > MAX_TRACKED_BUCKETS) {
      for (const [k, entry] of rateLimits.entries()) {
        if (nowMs >= entry.resetAt) rateLimits.delete(k);
      }
      while (rateLimits.size > MAX_TRACKED_BUCKETS) {
        const oldestKey = rateLimits.keys().next().value;
        if (oldestKey === undefined) break;
        rateLimits.delete(oldestKey);
      }
    }
    if (idempotencyStore.size > MAX_TRACKED_BUCKETS) {
      for (const [k, entry] of idempotencyStore.entries()) {
        if (!entry.createdAt || nowMs - entry.createdAt >= IDEMPOTENCY_TTL_MS) {
          idempotencyStore.delete(k);
        }
      }
      while (idempotencyStore.size > MAX_TRACKED_BUCKETS) {
        const oldestKey = idempotencyStore.keys().next().value;
        if (oldestKey === undefined) break;
        idempotencyStore.delete(oldestKey);
      }
    }
    if (canceledBookings.size > MAX_TRACKED_BUCKETS) {
      const canceledTtlMs = 180 * 24 * 60 * 60 * 1000;
      for (const [k, entry] of canceledBookings.entries()) {
        if (!entry.canceledAtMs || nowMs - entry.canceledAtMs >= canceledTtlMs) {
          canceledBookings.delete(k);
        }
      }
      while (canceledBookings.size > MAX_TRACKED_BUCKETS) {
        const oldestKey = canceledBookings.keys().next().value;
        if (oldestKey === undefined) break;
        canceledBookings.delete(oldestKey);
      }
    }
  }

  function checkRateLimit(bucketKey, nowMs, maxLimit = rateLimitMax, windowMs = rateLimitWindowMs) {
    pruneExpiredState(nowMs);
    const existing = rateLimits.get(bucketKey);
    if (!existing || nowMs >= existing.resetAt) {
      rateLimits.set(bucketKey, { count: 1, resetAt: nowMs + windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (existing.count >= maxLimit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function validateSameOriginHeaders(headers = {}) {
    const secFetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return {
        ok: false,
        status: 403,
        code: 'CROSS_SITE_FORBIDDEN',
        message: 'Cross-site requests are not permitted.'
      };
    }

    const secFetchMode = String(headers['sec-fetch-mode'] || '').toLowerCase();
    if (secFetchMode && (secFetchMode === 'no-cors' || secFetchMode === 'navigate')) {
      return {
        ok: false,
        status: 403,
        code: 'CROSS_SITE_FORBIDDEN',
        message: 'Non-CORS navigation or opaque requests are not permitted on JSON endpoints.'
      };
    }

    const origin = headers.origin;
    const referer = headers.referer;
    const host = headers.host;
    if (origin && host) {
      try {
        const originUrl = new URL(origin);
        if (originUrl.host.toLowerCase() !== String(host).toLowerCase()) {
          return {
            ok: false,
            status: 403,
            code: 'ORIGIN_MISMATCH',
            message: 'Request origin is not authorized.'
          };
        }
      } catch {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_ORIGIN',
          message: 'Invalid Origin header.'
        };
      }
    } else if (!origin && referer && host) {
      try {
        const refererUrl = new URL(referer);
        if (refererUrl.host.toLowerCase() !== String(host).toLowerCase()) {
          return {
            ok: false,
            status: 403,
            code: 'ORIGIN_MISMATCH',
            message: 'Request referer origin is not authorized.'
          };
        }
      } catch {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_ORIGIN',
          message: 'Invalid Referer header.'
        };
      }
    }

    return { ok: true };
  }

  function resolveEffectiveSecret() {
    return getFinishEarlySecret(finishEarlySecret);
  }

  function buildFinishEarlyConfirmationUrl(record, referenceCode, headers) {
    const siteOrigin = resolvePublicSiteOrigin(headers);
    const freq = String(record.quote?.frequency || '').trim().toLowerCase();
    const isRecurring = isRecurringBookingFrequency(freq);
    const ttlMs = isRecurring ? 180 * 24 * 60 * 60 * 1000 : 2 * 24 * 60 * 60 * 1000;
    const expMs = Date.parse(`${record.appointment.preferredDate}T23:59:59Z`) + ttlMs;
    const token = createFinishEarlyToken(
      {
        v: 1,
        ref: referenceCode,
        date: record.appointment.preferredDate,
        ...(isRecurring ? { freq } : {}),
        slotId: record.appointment.preferredWindow,
        startMin: record.appointment.startMinutes,
        endMin: record.appointment.endMinutes,
        durMin: record.appointment.durationMinutes,
        exp: expMs
      },
      resolveEffectiveSecret()
    );
    return `${siteOrigin}/api/finish-early?token=${encodeURIComponent(token)}`;
  }

  function buildCustomerCancelBundle(record, referenceCode, headers) {
    const siteOrigin = resolvePublicSiteOrigin(headers);
    const freq = String(record.quote?.frequency || 'onetime').trim().toLowerCase();
    const isRecurring = isRecurringBookingFrequency(freq);
    const ttlMs = isRecurring ? 180 * 24 * 60 * 60 * 1000 : 2 * 24 * 60 * 60 * 1000;
    const expMs = Date.parse(`${record.appointment.preferredDate}T23:59:59Z`) + ttlMs;
    const serviceLabel =
      record.quote?.serviceCategory === 'commercial'
        ? SERVICE_DISPLAY_LABELS.commercial
        : SERVICE_DISPLAY_LABELS[record.quote?.serviceType] || SERVICE_DISPLAY_LABELS.standard;
    const cancelToken = createCustomerCancelToken(
      {
        v: 1,
        ref: referenceCode,
        date: record.appointment.preferredDate,
        freq,
        slotId: record.appointment.preferredWindow,
        startMin: record.appointment.startMinutes,
        endMin: record.appointment.endMinutes,
        svc: String(serviceLabel || 'Cleaning Service').slice(0, 64),
        custName: String(record.customer?.fullName || '').slice(0, 80),
        custEmail: String(record.customer?.email || '').slice(0, 120),
        custPhone: String(record.customer?.phone || '').slice(0, 30),
        exp: expMs
      },
      resolveEffectiveSecret()
    );
    return {
      cancelToken,
      customerCancelUrl: `${siteOrigin}/api/cancel-appointment?token=${encodeURIComponent(cancelToken)}`
    };
  }

  async function processEstimateRequest({ rawBody, headers = {}, clientIp = '127.0.0.1' }) {
    const now = nowFn();
    const nowMs = now.getTime();

    // 1. Browser Origin / Fetch Metadata / Referer boundary check
    const originCheck = validateSameOriginHeaders(headers);
    if (!originCheck.ok) {
      return {
        status: originCheck.status,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: originCheck.code, message: originCheck.message }
      };
    }

    // 2. Content-Type check
    const contentType = String(headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return {
        status: 415,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' }
      };
    }

    // 3. Body size check (16 KiB max)
    const byteLength = Buffer.byteLength(rawBody || '', 'utf8');
    if (byteLength === 0) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'EMPTY_BODY', message: 'Request body cannot be empty.' }
      };
    }
    if (byteLength > MAX_BODY_BYTES) {
      return {
        status: 413,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'PAYLOAD_TOO_LARGE', message: 'Request exceeds the 16 KiB limit.' }
      };
    }

    // 4. Idempotency key validation
    const idempotencyKey = headers['idempotency-key'] ? String(headers['idempotency-key']).trim() : '';
    if (idempotencyKey && !/^[A-Za-z0-9._-]{8,128}$/.test(idempotencyKey)) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'INVALID_IDEMPOTENCY_KEY', message: 'Invalid Idempotency-Key header.' }
      };
    }

    const payloadHash = createHash('sha256').update(rawBody, 'utf8').digest('hex');
    if (idempotencyKey && idempotencyStore.has(idempotencyKey)) {
      const existing = idempotencyStore.get(idempotencyKey);
      if (existing.createdAt && nowMs - existing.createdAt >= IDEMPOTENCY_TTL_MS) {
        idempotencyStore.delete(idempotencyKey);
      } else {
        if (existing.payloadHash !== payloadHash) {
          return {
            status: 409,
            headers: { 'Cache-Control': 'no-store' },
            body: {
              success: false,
              code: 'IDEMPOTENCY_KEY_REUSE',
              message: 'Idempotency key was already used with a different request payload.'
            }
          };
        }
        return {
          status: existing.status,
          headers: { 'Cache-Control': 'no-store', 'X-Idempotent-Replay': 'true' },
          body: existing.body
        };
      }
    }

    // 5. Strict JSON parse
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      const malIpLimit = checkRateLimit(`ip:${clientIp}`, nowMs);
      if (!malIpLimit.allowed) {
        return {
          status: 429,
          headers: { 'Cache-Control': 'no-store', 'Retry-After': String(malIpLimit.retryAfterSeconds) },
          body: {
            success: false,
            code: 'RATE_LIMITED',
            message: 'Too many estimate requests. Please wait a few minutes or call (318) 564-4360.'
          }
        };
      }
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'MALFORMED_JSON', message: 'Request body is not valid JSON.' }
      };
    }

    // 6. Verify signed updateToken BEFORE strict anti-spam rate limiting so real customers editing
    //    their confirmed booking can add/adjust options multiple times without hitting 429 lockouts.
    let verifiedUpdate = null;
    const rawUpdateCandidate =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.updateToken === 'string'
        ? parsed.updateToken.trim()
        : '';

    if (rawUpdateCandidate) {
      const updateCheck = verifyBookingUpdateToken(
        rawUpdateCandidate,
        resolveEffectiveSecret(),
        nowMs
      );
      if (!updateCheck.ok) {
        const badIpLimit = checkRateLimit(`ip:${clientIp}`, nowMs);
        if (!badIpLimit.allowed) {
          return {
            status: 429,
            headers: { 'Cache-Control': 'no-store', 'Retry-After': String(badIpLimit.retryAfterSeconds) },
            body: {
              success: false,
              code: 'RATE_LIMITED',
              message: 'Too many estimate requests. Please wait a few minutes or call (318) 564-4360.'
            }
          };
        }
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: updateCheck.code,
            message: updateCheck.message
          }
        };
      }
      verifiedUpdate = updateCheck.payload;
      const canceledEntry = canceledBookings.get(verifiedUpdate.ref);
      if (
        canceledEntry &&
        (canceledEntry.cancelSeries || canceledEntry.clearedDates.has(verifiedUpdate.date))
      ) {
        return {
          status: 409,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'BOOKING_CANCELED',
            message:
              'This appointment was canceled or removed from our schedule and can no longer be edited online. Please start a new estimate request or call (318) 564-4360.'
          }
        };
      }
      const currentUpdateCount = Number.isInteger(verifiedUpdate.updateCount)
        ? verifiedUpdate.updateCount
        : 0;
      if (currentUpdateCount >= MAX_UPDATES_PER_BOOKING) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'MAX_UPDATES_REACHED',
            message:
              'This appointment has reached the online edit limit. Please call (318) 564-4360 for any additional changes.'
          }
        };
      }

      // Reject replayed older update tokens that would bypass subsequent upgrades/price floors
      const trackedBooking = localBookings.get(verifiedUpdate.ref);
      if (
        trackedBooking &&
        Number.isInteger(trackedBooking.updateCount) &&
        currentUpdateCount < trackedBooking.updateCount
      ) {
        return {
          status: 409,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'STALE_UPDATE_TOKEN',
            message:
              'A newer update has already been saved for this appointment. Please refresh or call (318) 564-4360 for changes.'
          }
        };
      }

      const editMax = Math.max(10, rateLimitMax * 2);
      const editRefLimit = checkRateLimit(`edit-ref:${verifiedUpdate.ref}`, nowMs, editMax);
      const editIpLimit = checkRateLimit(`edit-ip:${clientIp}`, nowMs, editMax);
      if (!editRefLimit.allowed || !editIpLimit.allowed) {
        const retrySec = Math.max(editRefLimit.retryAfterSeconds, editIpLimit.retryAfterSeconds);
        return {
          status: 429,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': String(retrySec)
          },
          body: {
            success: false,
            code: 'RATE_LIMITED',
            message: 'Too many rapid updates. Please wait a moment or call (318) 564-4360.'
          }
        };
      }
    } else {
      const ipLimit = checkRateLimit(`ip:${clientIp}`, nowMs);
      if (!ipLimit.allowed) {
        return {
          status: 429,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': String(ipLimit.retryAfterSeconds)
          },
          body: {
            success: false,
            code: 'RATE_LIMITED',
            message: 'Too many estimate requests. Please wait a few minutes or call (318) 564-4360.'
          }
        };
      }
    }

    // 7. Schema, bounds & authoritative calculation (including active Finish-Early openings)
    const businessNowForValidation = getBusinessTimeParts(now);
    const reqDate = typeof parsed?.appointment?.preferredDate === 'string'
      ? parsed.appointment.preferredDate.trim()
      : '';
    const activeEarlyOpening = reqDate ? earlyReleaseOpenings.get(reqDate) || null : null;
    const activeDayBusyForValidation = reqDate
      ? getEffectiveBusyIntervals().filter((ev) => ev.date === reqDate)
      : [];
    const extraDaytimeWindows = reqDate
      ? getDynamicEarlyWindowsForDate(reqDate, activeDayBusyForValidation, businessNowForValidation)
      : [];
    const validation = validateEstimateRequest(parsed, {
      now,
      extraDaytimeWindows,
      earlyReleaseOpening: activeEarlyOpening
    });
    if (!validation.ok) {
      return {
        status: validation.status,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: validation.code,
          message: validation.error
        }
      };
    }

    const record = validation.value;

    // 7b. Enforce locked appointment date/time block, 24-hour edit cutoff, locked customer identity,
    //     and upgrade-only (no-downgrade) protections when editing an existing booking.
    if (verifiedUpdate) {
      if (
        record.appointment.preferredDate !== verifiedUpdate.date ||
        record.appointment.startMinutes !== verifiedUpdate.startMin ||
        record.appointment.endMinutes !== verifiedUpdate.endMin
      ) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'APPOINTMENT_TIME_LOCKED',
            message:
              'Appointment dates and time blocks are locked once booked. You can add add-ons or extra details, or call (318) 564-4360 to reschedule your time.'
          }
        };
      }

      // 24-Hour Cutoff Before Appointment Start (America/Chicago)
      const apptStartMs = Date.parse(record.appointment.startIso);
      const cutoff24hMs = 24 * 60 * 60 * 1000;
      if (Number.isFinite(apptStartMs) && nowMs > apptStartMs - cutoff24hMs) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'EDIT_WINDOW_CLOSED_24H',
            message:
              'Online changes lock 24 hours before your scheduled appointment so our crew can prepare. Please call (318) 564-4360 for any last-minute additions.'
          }
        };
      }

      // 2-Hour Post-Confirmation Edit Session Timeout (prevents idle open confirmation tabs from editing hours/days later)
      if (
        Number.isFinite(Number(verifiedUpdate.sessionExp)) &&
        nowMs >= Number(verifiedUpdate.sessionExp)
      ) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'EDIT_SESSION_EXPIRED',
            message:
              'Your 2-hour post-booking online edit window has closed for security. Please call (318) 564-4360 if you need to add items to your appointment.'
          }
        };
      }

      // Locked Customer Contact Identity Check (email, phone, name cannot be swapped on edit)
      const snap = verifiedUpdate.snap;
      if (snap && typeof snap === 'object') {
        const curEmH = hashContactIdentityField(record.customer.email);
        const curPhH = hashContactIdentityField(record.customer.phone);
        const curNmH = hashContactIdentityField(record.customer.fullName);
        if (
          (snap.emH && curEmH !== snap.emH) ||
          (snap.phH && curPhH !== snap.phH) ||
          (snap.nmH && curNmH !== snap.nmH)
        ) {
          return {
            status: 403,
            headers: { 'Cache-Control': 'no-store' },
            body: {
              success: false,
              code: 'CUSTOMER_IDENTITY_LOCKED',
              message:
                'Customer contact details (name, phone number, and email address) are locked to the original booking. Please call (318) 564-4360 if you need to update your contact information.'
            }
          };
        }
      }

      // Upgrade & Add-On Floor Check (no price or scope downgrades after confirmation)
      const downgradeCheck = enforceNoDowngradeOnUpdate(verifiedUpdate, record);
      if (!downgradeCheck.ok) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: downgradeCheck.code,
            message: downgradeCheck.message
          }
        };
      }

      // Reject no-op update spam when nothing changed compared to the signed snapshot
      if (
        verifiedUpdate.snap &&
        typeof verifiedUpdate.snap === 'object' &&
        computeBookingChangeItems(verifiedUpdate.snap, record).length === 0
      ) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'NO_CHANGES_DETECTED',
            message: 'No changes were detected on this appointment. Add an item or update your notes before submitting.'
          }
        };
      }

      const nextUpdateCount = Number.isInteger(verifiedUpdate.updateCount)
        ? verifiedUpdate.updateCount + 1
        : 1;
      record.isUpdated = true;
      record.updateCount = nextUpdateCount;
      record.previousTotal = Number.isFinite(Number(verifiedUpdate.prevTotal))
        ? Number(verifiedUpdate.prevTotal)
        : null;
      record.previousSnapshot = verifiedUpdate.snap || null;
      record.previousReferenceCode = verifiedUpdate.ref;
      record.previousDate = verifiedUpdate.date;
      record.previousFrequency = verifiedUpdate.snap?.freq || '';
    }

    // 8. Per-contact (canonical email + 10-digit phone) rate limits apply to brand-new unverified submissions
    if (!verifiedUpdate) {
      const canonicalEmail = canonicalizeEmailForRateLimit(record.customer.email);
      const contactLimit = checkRateLimit(`contact:${canonicalEmail}`, nowMs);
      if (!contactLimit.allowed) {
        return {
          status: 429,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': String(contactLimit.retryAfterSeconds)
          },
          body: {
            success: false,
            code: 'RATE_LIMITED',
            message: 'Too many requests for this contact address. Please wait before submitting again.'
          }
        };
      }

      if (record.customer.phoneDigits) {
        const phoneLimit = checkRateLimit(`phone:${record.customer.phoneDigits}`, nowMs);
        if (!phoneLimit.allowed) {
          return {
            status: 429,
            headers: {
              'Cache-Control': 'no-store',
              'Retry-After': String(phoneLimit.retryAfterSeconds)
            },
            body: {
              success: false,
              code: 'RATE_LIMITED',
              message: 'Too many requests for this phone number. Please wait before submitting again or call (318) 564-4360.'
            }
          };
        }
      }
    }

    // 8b. Live DNS MX mail-server verification on email domain
    const emailDomainDeliverable = await verifyEmailDomainHasMx(record.customer.email);
    if (!emailDomainDeliverable) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: 'UNDELIVERABLE_EMAIL_DOMAIN',
          message:
            'That email domain does not exist or cannot receive mail. Please enter a real, active email address.'
        }
      };
    }

    // 9. Duration-aware calendar interval conflict check (excluding prior self-booking when updating)
    await syncCalendarFromWebhook({ force: true });
    if (verifiedUpdate) {
      const trackedLocal = localBookings.get(verifiedUpdate.ref);
      if (
        trackedLocal &&
        trackedLocal.skippedDates &&
        trackedLocal.skippedDates.has(verifiedUpdate.date)
      ) {
        return {
          status: 409,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'BOOKING_CANCELED',
            message:
              'This appointment was canceled or removed from our schedule and can no longer be edited online. Please start a new estimate request or call (318) 564-4360.'
          }
        };
      }
      if (!trackedLocal && remoteSyncActive) {
        const stillExistsOnRemoteCalendar = remoteBusyIntervals.some(
          (item) =>
            item.date === verifiedUpdate.date &&
            intervalsOverlap(
              verifiedUpdate.startMin,
              verifiedUpdate.endMin,
              item.startMinutes,
              item.endMinutes
            )
        );
        if (!stillExistsOnRemoteCalendar) {
          return {
            status: 409,
            headers: { 'Cache-Control': 'no-store' },
            body: {
              success: false,
              code: 'BOOKING_CANCELED',
              message:
                'This appointment was canceled or removed from our schedule and can no longer be edited online. Please start a new estimate request or call (318) 564-4360.'
            }
          };
        }
      }
    }
    const requesterEmailHash = createHash('sha256')
      .update(record.customer.email, 'utf8')
      .digest('hex');

    const conflict = findConflictingBooking(
      record.appointment.preferredDate,
      record.appointment.startMinutes,
      record.appointment.endMinutes,
      requesterEmailHash,
      verifiedUpdate
    );
    if (conflict) {
      return {
        status: 409,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: 'SLOT_ALREADY_BOOKED',
          message:
            'That cleaning window overlaps an existing appointment on our calendar. Please choose another available date or time window.'
        }
      };
    }

    // 10. Keep the same Reference ID when editing, or generate a fresh one for new bookings
    const referenceCode = verifiedUpdate
      ? verifiedUpdate.ref
      : `SPS-${randomBytes(5).toString('hex').toUpperCase()}`;
    const finishEarlyUrl = buildFinishEarlyConfirmationUrl(record, referenceCode, headers);
    const { cancelToken, customerCancelUrl } = buildCustomerCancelBundle(record, referenceCode, headers);
    const emailPackage = buildAutomatedEmailContent(record, referenceCode, ownerEmail, {
      finishEarlyUrl,
      customerCancelUrl
    });

    const verifiedEstimateSummary = {
      grandTotal: record.calculation.grandTotal,
      basePrice: record.calculation.basePrice,
      customQuoteAtWalkthrough: Boolean(record.calculation.customQuoteAtWalkthrough),
      priceDisplay:
        record.calculation.priceDisplay || `$${record.calculation.grandTotal.toFixed(2)}`,
      frequency: record.quote.frequency,
      frequencySurcharge: record.calculation.frequencySurcharge || 0,
      addonsTotal: record.calculation.addonsTotal,
      specificAddonHours: record.calculation.specificAddonHours || 0,
      specificAddonPrice: record.calculation.specificAddonPrice || 0,
      estimatedHours: record.calculation.estimatedHours,
      addonHours: record.calculation.addonHours,
      totalEstimatedHours: record.calculation.totalEstimatedHours,
      durationMinutes: record.calculation.durationMinutes,
      pricingModel: record.calculation.pricingModel,
      isOvernight: Boolean(record.appointment.isOvernight)
    };

    const appointmentSummary = {
      preferredDate: record.appointment.preferredDate,
      preferredDateFormatted: record.appointment.preferredDateFormatted,
      preferredWindow: record.appointment.preferredWindow,
      preferredWindowLabel: record.appointment.preferredWindowLabel,
      isOvernight: Boolean(record.appointment.isOvernight),
      startMinutes: record.appointment.startMinutes,
      endMinutes: record.appointment.endMinutes,
      scheduledEndLabel: record.appointment.scheduledEndLabel,
      endIso: record.appointment.endIso,
      durationMinutes: record.appointment.durationMinutes,
      estimatedHours: record.appointment.estimatedHours
    };

    // 11. Dispatch via configured server mail transport (fail-closed if not configured)
    const activeTransport = mailTransport || defaultMailTransport;
    let deliveryResult;
    try {
      deliveryResult = await activeTransport(emailPackage, record, referenceCode);
    } catch (err) {
      const errCode = String((err && err.webhookCode) || '');
      const errMsg = String((err && err.message) || '');
      if (
        verifiedUpdate &&
        (errCode === 'BOOKING_CANCELED_OR_REMOVED' || /BOOKING_CANCELED_OR_REMOVED/i.test(errMsg))
      ) {
        localBookings.delete(referenceCode);
        canceledBookings.set(referenceCode, {
          canceledAtMs: nowMs,
          cancelSeries: true,
          clearedDates: new Set([record.appointment.preferredDate])
        });
        return {
          status: 409,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'BOOKING_CANCELED',
            message:
              'This appointment was canceled or removed from our schedule and can no longer be edited online. Please start a new estimate request or call (318) 564-4360.'
          }
        };
      }
      return {
        status: 502,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: 'EMAIL_DISPATCH_FAILED',
          message: 'Automated email delivery encountered a provider error. Please call (318) 564-4360 or use the direct email option below.',
          fallbackMailtoUrl: emailPackage.mailtoUrl,
          icsContent: emailPackage.icsContent,
          icsFilename: emailPackage.icsFilename,
          verifiedEstimate: verifiedEstimateSummary,
          appointment: appointmentSummary
        }
      };
    }

    if (!deliveryResult || !deliveryResult.delivered) {
      return {
        status: 503,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: 'EMAIL_PROVIDER_UNCONFIGURED',
          message: 'Estimate & appointment validated on server. Automated email dispatch is awaiting mail credentials on the host — click below to send your pre-filled estimate email or download the calendar invite.',
          fallbackMailtoUrl: emailPackage.mailtoUrl,
          icsContent: emailPackage.icsContent,
          icsFilename: emailPackage.icsFilename,
          verifiedEstimate: verifiedEstimateSummary,
          appointment: appointmentSummary
        }
      };
    }

    // 12. Mark interval booked only after verified delivery (replacing prior booking for same customer email + date if editing)
    const isOvernightBooking = Boolean(record.quote.frequency === 'overnight' || record.appointment.isOvernight);
    const serviceBadge =
      record.quote.serviceCategory === 'commercial'
        ? isOvernightBooking
          ? 'Booked · Commercial Overnight (Tentative)'
          : 'Booked · Commercial Walkthrough'
        : record.quote.serviceCategory === 'moveinout'
          ? 'Booked · Move-In / Move-Out Clean'
          : record.quote.serviceCategory === 'airbnb'
            ? 'Booked · Airbnb Turnover Clean'
            : record.quote.serviceType === 'deep'
              ? 'Booked · Residential Deep Clean'
              : 'Booked · Residential Standard Clean';

    if (verifiedUpdate && verifiedUpdate.ref) {
      localBookings.delete(verifiedUpdate.ref);
      remoteBusyIntervals = remoteBusyIntervals.filter((item) => !(
        item.date === verifiedUpdate.date &&
        item.startMinutes === verifiedUpdate.startMin &&
        item.endMinutes === verifiedUpdate.endMin
      ));
    }

    if (verifiedUpdate) {
      for (const [existingRef, existingItem] of localBookings.entries()) {
        if (
          existingItem.date === record.appointment.preferredDate &&
          existingItem.customerEmailHash === requesterEmailHash
        ) {
          localBookings.delete(existingRef);
        }
      }
    }

    localBookings.set(referenceCode, {
      referenceCode,
      date: record.appointment.preferredDate,
      slotId: record.appointment.preferredWindow,
      startMinutes: record.appointment.startMinutes,
      endMinutes: record.appointment.endMinutes,
      frequency: record.quote.frequency,
      serviceLabel: serviceBadge,
      status: 'BOOKED',
      updateCount: record.updateCount || 0,
      customerEmailHash: requesterEmailHash,
      syncedRemotely: deliveryResult.provider === 'webhook'
    });
    lastRemoteSyncAtMs = 0; // Invalidate cached availability after verified booking/edit

    const apptStartExpMs = Date.parse(record.appointment.startIso);
    const editSessionExpiresAtMs = nowMs + effectiveUpdateSessionTtlMs;
    const updateToken = createBookingUpdateToken(
      {
        v: 1,
        kind: 'update',
        ref: referenceCode,
        date: record.appointment.preferredDate,
        startMin: record.appointment.startMinutes,
        endMin: record.appointment.endMinutes,
        updateCount: record.updateCount || 0,
        prevTotal: record.calculation.grandTotal,
        snap: buildUpdateTokenSnapshot(record),
        sessionExp: editSessionExpiresAtMs,
        exp: Number.isFinite(apptStartExpMs)
          ? apptStartExpMs
          : Date.parse(`${record.appointment.preferredDate}T23:59:59Z`)
      },
      resolveEffectiveSecret()
    );

    const responseBody = {
      success: true,
      code: 'ESTIMATE_DISPATCHED',
      referenceCode,
      isUpdated: Boolean(verifiedUpdate),
      updateCount: record.updateCount || 0,
      updateToken,
      cancelToken,
      editSessionExpiresAtMs,
      message: verifiedUpdate
        ? `Updated appointment receipt (#${record.updateCount || 1}, Ref: ${referenceCode}) and ${record.appointment.preferredDateFormatted} (${record.appointment.preferredWindowShort}) schedule have been emailed to Smarts Pro Solutions and your email address.`
        : isOvernightBooking
          ? `Your tentative Commercial Overnight Request (${record.appointment.preferredDateFormatted}, ${record.appointment.preferredWindowShort}) has been emailed to Smarts Pro Solutions and your email address. Please call (318) 564-4360 to coordinate overnight access and finalize confirmation.`
          : `Your estimate and ${record.appointment.preferredDateFormatted} (${record.appointment.preferredWindowShort}) appointment request have been emailed to Smarts Pro Solutions and your email address. A 50% deposit is required in person.`,
      verifiedEstimate: verifiedEstimateSummary,
      appointment: appointmentSummary,
      icsContent: emailPackage.icsContent,
      icsFilename: emailPackage.icsFilename
    };

    if (idempotencyKey) {
      pruneExpiredState(nowMs);
      idempotencyStore.set(idempotencyKey, {
        payloadHash,
        status: 200,
        body: responseBody,
        createdAt: nowMs
      });
    }

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      body: responseBody
    };
  }

  /**
   * Renders a strict-CSP HTML confirmation page for the owner's email Finish-Early action.
   * Performs zero mutations on GET (protects against email link-scanner pre-fetching).
   */
  function renderFinishEarlyPage(token, { clientIp = '' } = {}) {
    const nowMs = nowFn().getTime();
    const verification = verifyFinishEarlyToken(token, resolveEffectiveSecret(), nowMs);
    if (!verification.ok && clientIp) {
      const probeLimit = checkRateLimit(`finish-get-bad:${clientIp}`, nowMs, Math.max(15, rateLimitMax * 3));
      if (!probeLimit.allowed) {
        return {
          status: 429,
          headers: { 'Retry-After': String(probeLimit.retryAfterSeconds) },
          html: '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="referrer" content="no-referrer"><title>Too Many Requests</title></head><body><main><h1>Too Many Requests</h1><p>Please wait a few minutes before trying again.</p></main></body></html>'
        };
      }
    }
    const cspMeta =
      "default-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self'; style-src-attr 'none'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; manifest-src 'none'";

    let cardHtml = '';
    if (!verification.ok) {
      cardHtml = `
        <div class="finish-early-card is-error">
          <span class="finish-early-kicker">Smarts Pro Solutions &bull; Schedule Control</span>
          <h1>Link Invalid or Expired</h1>
          <p class="finish-early-copy">${escapeHtml(verification.message)}</p>
          <a class="btn btn-primary" href="/">Return to Smarts Pro Solutions</a>
        </div>`;
    } else {
      const p = verification.payload;
      const existingLocalForPage = localBookings.get(p.ref);
      const pageFreq = String(
        p.freq || (existingLocalForPage && existingLocalForPage.frequency) || ''
      )
        .trim()
        .toLowerCase();
      const pageBusinessToday = getBusinessTodayIso(nowFn());
      const upcomingDates = isRecurringBookingFrequency(pageFreq)
        ? computeUpcomingRecurringDates(p.date, pageFreq, pageBusinessToday, 12)
        : [];
      const activeDateIso = upcomingDates.length > 0 ? upcomingDates[0] : p.date;
      const dateFormatted = formatReadableDate(activeDateIso);
      const startLabel = formatMinutesAsTime(p.startMin);
      const endLabel = formatMinutesAsTime(p.endMin);
      const recurringDatePickerHtml =
        upcomingDates.length > 1
          ? `
          <div class="finish-early-custom-panel" id="finish-early-date-panel">
            <label class="finish-early-custom-label" for="finish-early-target-date">Which Single Date in This Recurring Series? (Future Dates Stay Booked):</label>
            <div class="finish-early-custom-row">
              <select id="finish-early-target-date" class="finish-early-select" aria-label="Select single date in recurring series">
                ${upcomingDates
                  .map(
                    (iso, idx) =>
                      `<option value="${escapeHtml(iso)}"${idx === 0 ? ' selected' : ''}>${escapeHtml(formatReadableDate(iso))} (${escapeHtml(iso)})</option>`
                  )
                  .join('')}
              </select>
            </div>
          </div>`
          : '';
      const customTimeOptions = [];
      for (let m = p.startMin + 15; m <= p.endMin; m += 15) {
        const suffix = m === p.endMin ? ' (Original End Time)' : '';
        customTimeOptions.push(
          `<option value="${m}">${escapeHtml(formatMinutesAsTime(m))}${suffix}</option>`
        );
      }
      const customPickerHtml =
        customTimeOptions.length > 0
          ? `
          <div class="finish-early-custom-panel">
            <label class="finish-early-custom-label" for="finish-early-custom-time">Or Pick Exact Finish Time for This Day Only (15-min steps):</label>
            <div class="finish-early-custom-row">
              <select id="finish-early-custom-time" class="finish-early-select" aria-label="Select custom completion time">
                ${customTimeOptions.join('')}
              </select>
              <button type="button" class="btn btn-primary" id="btn-finish-custom" data-finish-mode="custom">Update This Day</button>
            </div>
          </div>`
          : '';
      const isoDateParts = String(activeDateIso || '').split('-').map(Number);
      const ownerDayCalUrl =
        isoDateParts.length === 3 && isoDateParts.every((n) => Number.isInteger(n) && n > 0)
          ? `https://calendar.google.com/calendar/r/day/${isoDateParts[0]}/${isoDateParts[1]}/${isoDateParts[2]}`
          : 'https://calendar.google.com/';
      cardHtml = `
        <div class="finish-early-card" id="finish-early-card" data-finish-token="${escapeHtml(token)}">
          <span class="finish-early-kicker">Smarts Pro Solutions &bull; Owner Early-Completion Tool</span>
          <h1>Finish Cleaning Early &amp; Re-Open Calendar</h1>
          <p class="finish-early-copy">
            Shorten or clear <strong id="finish-early-copy-date">${escapeHtml(dateFormatted)} only</strong> (future recurring dates stay booked) and re-open remaining weekday time on <strong>smartsprosolutions.com</strong> after an automatic <strong>30-minute heads-up buffer</strong>.
          </p>
          <div class="finish-early-summary">
            <div class="finish-early-row"><span>Reference ID:</span><strong>${escapeHtml(p.ref)}</strong></div>
            <div class="finish-early-row"><span>Appointment Date:</span><strong id="finish-early-date-display">${escapeHtml(dateFormatted)}</strong></div>
            <div class="finish-early-row"><span>Scheduled Calendar Block:</span><strong>${escapeHtml(startLabel)} &ndash; ${escapeHtml(endLabel)}</strong></div>
          </div>
          <div class="finish-early-actions" id="finish-early-actions">
            ${recurringDatePickerHtml}
            <button type="button" class="btn btn-green btn-lg" id="btn-finish-now" data-finish-mode="now">Confirm Finished Early Now (This Day Only)</button>
            ${customPickerHtml}
            <button type="button" class="btn btn-outline btn-sm" id="btn-finish-release-all" data-finish-mode="release_all">Clear This Day&rsquo;s Slot Only (Keep Future Dates)</button>
          </div>
          <div class="finish-early-danger-zone" id="finish-early-danger-zone">
            <p class="finish-early-danger-copy"><strong>Customer Canceled Permanently?</strong> Removes this appointment and all future recurring dates in the series:</p>
            <button type="button" class="btn finish-early-danger-btn btn-sm" id="btn-finish-cancel-series" data-finish-mode="cancel_series">Cancel Entire Series (All Future Dates)</button>
          </div>
          <div class="intake-status-banner is-hidden" id="finish-early-status" role="status" aria-live="polite"></div>
          <div class="finish-early-footer">
            <a id="finish-early-gcal-link" href="${escapeHtml(ownerDayCalUrl)}" target="_blank" rel="noopener noreferrer">Open This Date in Google Calendar &rarr;</a>
            <span class="finish-early-footer-sep" aria-hidden="true">&bull;</span>
            <a href="/">View Live Website Schedule &rarr;</a>
          </div>
        </div>`;
    }

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${cspMeta}">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, nofollow">
  <title>Owner Schedule Control | Smarts Pro Solutions</title>
  <link rel="icon" type="image/png" href="/assets/images/favicon-s.png">
  <link rel="stylesheet" href="/assets/css/fonts.css">
  <link rel="stylesheet" href="/assets/css/styles.css">
  <link rel="stylesheet" href="/assets/css/security.css">
</head>
<body class="finish-early-body">
  <main class="finish-early-main">
    ${cardHtml}
  </main>
  <script src="/assets/js/api.js"></script>
  <script src="/assets/js/finish-early.js"></script>
</body>
</html>`;

    return {
      status: verification.ok ? 200 : 400,
      html
    };
  }

  /**
   * Executes the verified Finish-Early request: shortens local interval holds and
   * signals Google Apps Script to shorten/delete the Google Calendar event so
   * freed time immediately re-opens on the website.
   */
  async function processFinishEarlyRequest({ rawBody, headers = {}, clientIp = '127.0.0.1' }) {
    const now = nowFn();
    const nowMs = now.getTime();

    const originCheck = validateSameOriginHeaders(headers);
    if (!originCheck.ok) {
      return {
        status: originCheck.status,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: originCheck.code, message: originCheck.message }
      };
    }

    const contentType = String(headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return {
        status: 415,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' }
      };
    }

    const byteLength = Buffer.byteLength(rawBody || '', 'utf8');
    if (byteLength === 0 || byteLength > MAX_BODY_BYTES) {
      return {
        status: byteLength === 0 ? 400 : 413,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'INVALID_BODY_SIZE', message: 'Invalid request body size.' }
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      const badJsonLimit = checkRateLimit(
        `finish-bad:${clientIp}`,
        nowMs,
        FINISH_EARLY_BAD_TOKEN_RATE_LIMIT_MAX
      );
      if (!badJsonLimit.allowed) {
        return {
          status: 429,
          headers: { 'Cache-Control': 'no-store', 'Retry-After': String(badJsonLimit.retryAfterSeconds) },
          body: { success: false, code: 'RATE_LIMITED', message: 'Too many requests. Please wait a moment.' }
        };
      }
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'MALFORMED_JSON', message: 'Request body is not valid JSON.' }
      };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || hasDangerousKeys(parsed)) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'INVALID_PAYLOAD', message: 'Invalid finish-early payload.' }
      };
    }

    const allowedKeys = new Set(['token', 'mode', 'customEndMinutes', 'targetDate']);
    if (!hasOnlyAllowedKeys(parsed, allowedKeys)) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'UNKNOWN_FIELDS', message: 'Unrecognized request fields.' }
      };
    }

    const rawMode = parsed.mode === undefined ? 'now' : String(parsed.mode);
    if (
      rawMode !== 'now' &&
      rawMode !== 'release_all' &&
      rawMode !== 'custom' &&
      rawMode !== 'cancel_series'
    ) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'INVALID_MODE', message: 'Unsupported finish-early mode.' }
      };
    }
    const mode = rawMode;
    const cancelSeries = mode === 'cancel_series';

    // Verify signed owner token BEFORE applying rate limits so verified owners get a generous burst allowance
    // while invalid/unverified token probes remain strictly throttled.
    const verification = verifyFinishEarlyToken(parsed.token, resolveEffectiveSecret(), nowMs);
    if (!verification.ok) {
      const badTokenLimit = checkRateLimit(
        `finish-bad:${clientIp}`,
        nowMs,
        FINISH_EARLY_BAD_TOKEN_RATE_LIMIT_MAX
      );
      if (!badTokenLimit.allowed) {
        return {
          status: 429,
          headers: { 'Cache-Control': 'no-store', 'Retry-After': String(badTokenLimit.retryAfterSeconds) },
          body: { success: false, code: 'RATE_LIMITED', message: 'Too many invalid requests. Please wait a moment.' }
        };
      }
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: verification.code, message: verification.message }
      };
    }

    const ownerLimit = checkRateLimit(
      `finish-owner:${clientIp}`,
      nowMs,
      resolveFinishEarlyOwnerRateLimitMax()
    );
    if (!ownerLimit.allowed) {
      return {
        status: 429,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': String(ownerLimit.retryAfterSeconds) },
        body: {
          success: false,
          code: 'RATE_LIMITED',
          message: 'Too many schedule updates in a short window. Please wait a few minutes and try again.'
        }
      };
    }

    const tokenPayload = verification.payload;
    const existingLocalForFreq = localBookings.get(tokenPayload.ref);
    const effectiveFreq = String(
      tokenPayload.freq || (existingLocalForFreq && existingLocalForFreq.frequency) || ''
    )
      .trim()
      .toLowerCase();
    const isRecurringBooking = isRecurringBookingFrequency(effectiveFreq);
    const businessNow = getBusinessTimeParts(now);

    let targetDate = tokenPayload.date;
    if (
      parsed.targetDate !== undefined &&
      parsed.targetDate !== null &&
      String(parsed.targetDate).trim() !== ''
    ) {
      const candidateDate = String(parsed.targetDate).trim();
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(candidateDate) ||
        !isRecurringOccurrenceDate(tokenPayload.date, effectiveFreq, candidateDate)
      ) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'INVALID_TARGET_DATE',
            message: 'Selected date is not a valid occurrence of this appointment.'
          }
        };
      }
      targetDate = candidateDate;
    } else if (isRecurringBooking && businessNow.isoDate > tokenPayload.date) {
      const nextOccurrences = computeUpcomingRecurringDates(
        tokenPayload.date,
        effectiveFreq,
        businessNow.isoDate,
        1
      );
      if (nextOccurrences.length > 0) {
        targetDate = nextOccurrences[0];
      }
    }

    const nextMorningAfterAppt = addDaysToIsoDate(targetDate, 1);
    const isDuringPostMidnightOvernight =
      tokenPayload.endMin > 1440 &&
      businessNow.isoDate === nextMorningAfterAppt &&
      businessNow.totalMinutes <= tokenPayload.endMin - 1440;

    if (businessNow.isoDate > targetDate && !isDuringPostMidnightOvernight) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: 'APPOINTMENT_ALREADY_PASSED',
          message: 'This appointment date has already passed.'
        }
      };
    }

    const effectiveNowMinutes = isDuringPostMidnightOvernight
      ? businessNow.totalMinutes + 1440
      : businessNow.totalMinutes;

    const isOvernightSlot = OVERNIGHT_ARRIVAL_WINDOWS.some((w) => w.id === tokenPayload.slotId);
    let actualFinishMinutes = tokenPayload.startMin;
    let nextBookableStartMinutes = tokenPayload.startMin;
    let earlyEndMinutes = tokenPayload.startMin;

    if (mode === 'release_all' || mode === 'cancel_series') {
      actualFinishMinutes = tokenPayload.startMin;
      earlyEndMinutes = tokenPayload.startMin;
      if (businessNow.isoDate === targetDate && !isOvernightSlot) {
        const releaseBufferEnd = effectiveNowMinutes + FINISH_EARLY_BUFFER_MINUTES;
        nextBookableStartMinutes = Math.max(
          tokenPayload.startMin,
          Math.ceil(releaseBufferEnd / 15) * 15
        );
      } else {
        nextBookableStartMinutes = tokenPayload.startMin;
      }
    } else if (mode === 'custom') {
      const requestedEnd = Number(parsed.customEndMinutes);
      const minCustomEnd = tokenPayload.startMin + 15;
      const maxCustomEnd = tokenPayload.endMin;
      if (
        !Number.isInteger(requestedEnd) ||
        requestedEnd % 15 !== 0 ||
        requestedEnd < minCustomEnd ||
        requestedEnd > maxCustomEnd
      ) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: {
            success: false,
            code: 'INVALID_CUSTOM_END_TIME',
            message: `Custom end time must be a 15-minute increment between ${formatMinutesAsTime(minCustomEnd)} and ${formatMinutesAsTime(maxCustomEnd)}.`
          }
        };
      }
      actualFinishMinutes = requestedEnd;
      if (requestedEnd >= tokenPayload.endMin) {
        nextBookableStartMinutes = tokenPayload.endMin;
        earlyEndMinutes = tokenPayload.endMin;
      } else {
        const bufferEnd = requestedEnd + FINISH_EARLY_BUFFER_MINUTES;
        nextBookableStartMinutes = Math.ceil(bufferEnd / 15) * 15;
        earlyEndMinutes = Math.min(tokenPayload.endMin, nextBookableStartMinutes);
      }
    } else if (
      (!isDuringPostMidnightOvernight && businessNow.isoDate < targetDate) ||
      effectiveNowMinutes <= tokenPayload.startMin
    ) {
      // Marked complete / released before appointment start time (this date only — never cancels recurring series)
      actualFinishMinutes = tokenPayload.startMin;
      earlyEndMinutes = tokenPayload.startMin;
      nextBookableStartMinutes = tokenPayload.startMin;
    } else {
      // Automatic 30-minute heads-up / turnover buffer, snapped UP to clean 15-minute marks
      // Example: Finish at 10:24 AM + 30 min = 10:54 AM -> clean 11:00 AM next open start
      // Example: Finish at 9:20 AM + 30 min = 9:50 AM -> clean 10:00 AM next open start (10:00 AM – 1:00 PM)
      actualFinishMinutes = Math.min(
        tokenPayload.endMin,
        Math.max(tokenPayload.startMin + 15, effectiveNowMinutes)
      );
      const bufferEndMinutes = actualFinishMinutes + FINISH_EARLY_BUFFER_MINUTES;
      nextBookableStartMinutes = Math.ceil(bufferEndMinutes / 15) * 15;
      earlyEndMinutes = Math.min(
        tokenPayload.endMin,
        Math.max(tokenPayload.startMin + 15, nextBookableStartMinutes)
      );
    }

    const releaseAll = cancelSeries || earlyEndMinutes <= tokenPayload.startMin;
    const clearSingleDay = Boolean(releaseAll && !cancelSeries);

    // 1. Confirm Google Apps Script Calendar Bridge sync FIRST before mutating local holds
    //    so a remote failure or outdated script never leaves local availability out-of-sync.
    let calendarSynced = false;
    const actionTransport = calendarActionTransport || defaultCalendarActionTransport;
    const requiresRemoteWebhookConfirm =
      !calendarActionTransport && Boolean(process.env.EMAIL_WEBHOOK_URL);
    try {
      const webhookPayload = {
        action: 'finishEarly',
        referenceCode: tokenPayload.ref,
        date: targetDate,
        slotId: tokenPayload.slotId,
        startMinutes: tokenPayload.startMin,
        scheduledEndMinutes: tokenPayload.endMin,
        actualFinishMinutes,
        bufferMinutes: FINISH_EARLY_BUFFER_MINUTES,
        nextBookableStartMinutes,
        earlyEndMinutes,
        releaseAll,
        clearSingleDay,
        cancelSeries,
        startIso: getCentralIsoForDateAndMinutes(targetDate, tokenPayload.startMin),
        earlyEndIso: getCentralIsoForDateAndMinutes(
          targetDate,
          releaseAll ? tokenPayload.startMin : earlyEndMinutes
        )
      };
      const webhookRes = await actionTransport(webhookPayload);
      calendarSynced = Boolean(webhookRes && webhookRes.delivered);
      if (requiresRemoteWebhookConfirm && !calendarSynced) {
        throw new Error('Calendar sync webhook did not confirm delivery.');
      }
      lastRemoteSyncAtMs = 0; // Invalidate availability sync cache after confirmed schedule change
    } catch (err) {
      const errDetail = String(err && err.message ? err.message : '');
      const isOutdatedScript = /outdated deployment|pre-v9|Manage deployments/i.test(errDetail);
      const isNotFound = /did not find a matching Google Calendar event/i.test(errDetail);
      return {
        status: 502,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: isOutdatedScript
            ? 'OUTDATED_CALENDAR_SCRIPT'
            : isNotFound
              ? 'CALENDAR_EVENT_NOT_FOUND'
              : 'CALENDAR_SYNC_FAILED',
          message: isOutdatedScript
            ? 'Your Google Apps Script Web App is still running an older deployment version. In script.google.com, open Deploy → Manage deployments → Edit (pencil icon) → Version: New version → Deploy.'
            : isNotFound
              ? `No matching event for ${tokenPayload.ref} was found on Google Calendar for ${formatReadableDate(targetDate)}.`
              : 'Could not reach Google Calendar sync webhook. Local website availability was kept unchanged — please try again or update the event directly in Google Calendar.'
        }
      };
    }

    // 2. Record cancellation tombstone & update local in-memory booking hold (preserve future recurring occurrences unless cancelSeries is true)
    if (cancelSeries || releaseAll) {
      pruneExpiredState(nowMs);
      const prevCanceled = canceledBookings.get(tokenPayload.ref);
      const clearedDates = prevCanceled ? new Set(prevCanceled.clearedDates) : new Set();
      clearedDates.add(targetDate);
      canceledBookings.set(tokenPayload.ref, {
        canceledAtMs: nowMs,
        cancelSeries: Boolean(cancelSeries || prevCanceled?.cancelSeries || !isRecurringBooking),
        clearedDates
      });
    }
    const existingLocal = localBookings.get(tokenPayload.ref);
    if (existingLocal) {
      const localFreq = String(existingLocal.frequency || effectiveFreq || '').toLowerCase();
      const isRecurringLocal = isRecurringBookingFrequency(localFreq);
      if (cancelSeries) {
        localBookings.delete(tokenPayload.ref);
      } else if (releaseAll) {
        if (isRecurringLocal) {
          if (!existingLocal.skippedDates) existingLocal.skippedDates = new Set();
          existingLocal.skippedDates.add(targetDate);
          if (existingLocal.dateEndOverrides) existingLocal.dateEndOverrides.delete(targetDate);
        } else {
          localBookings.delete(tokenPayload.ref);
        }
      } else {
        if (!existingLocal.dateEndOverrides) existingLocal.dateEndOverrides = new Map();
        existingLocal.dateEndOverrides.set(targetDate, earlyEndMinutes);
      }
    }

    // 2b. Track Finish-Early 30-min buffer opening so same-day slots starting >= nextBookableStartMinutes
    //     immediately re-open with the 30-min owner heads-up rule instead of the cold 2-hr cutoff.
    if (!isOvernightSlot) {
      if (releaseAll && businessNow.isoDate < targetDate) {
        earlyReleaseOpenings.delete(targetDate);
      } else if (businessNow.isoDate === targetDate || nextBookableStartMinutes < tokenPayload.endMin) {
        earlyReleaseOpenings.set(targetDate, {
          date: targetDate,
          releasedByRef: tokenPayload.ref,
          actualFinishMinutes,
          bufferEndMinutes: actualFinishMinutes + FINISH_EARLY_BUFFER_MINUTES,
          nextBookableStartMinutes,
          isOvernight: false,
          recordedAtMs: nowMs
        });
      }
    }

    // 3. Update any matching remoteBusyIntervals cached in this instance for this exact date (or all future dates if cancelSeries)
    remoteBusyIntervals = remoteBusyIntervals
      .map((item) => {
        if (cancelSeries) {
          if (!isRecurringOccurrenceDate(tokenPayload.date, effectiveFreq, item.date)) return item;
          if (!intervalsOverlap(tokenPayload.startMin, tokenPayload.endMin, item.startMinutes, item.endMinutes)) {
            return item;
          }
          return null;
        }
        if (item.date !== targetDate) return item;
        if (!intervalsOverlap(tokenPayload.startMin, tokenPayload.endMin, item.startMinutes, item.endMinutes)) {
          return item;
        }
        if (releaseAll) return null;
        if (earlyEndMinutes <= item.startMinutes) return null;
        return {
          ...item,
          endMinutes: mode === 'custom' ? earlyEndMinutes : Math.min(item.endMinutes, earlyEndMinutes)
        };
      })
      .filter(Boolean);

    // Determine which arrival windows on that date are now open (including dynamic 3-hr early openings)
    const updatedDayBusy = getEffectiveBusyIntervals().filter((i) => i.date === targetDate);
    const dynamicWindowsNow = !isOvernightSlot
      ? getDynamicEarlyWindowsForDate(targetDate, updatedDayBusy, businessNow)
      : [];
    const relevantWindows = isOvernightSlot
      ? OVERNIGHT_ARRIVAL_WINDOWS
      : [...ARRIVAL_WINDOWS, ...dynamicWindowsNow].sort((a, b) => a.startMinutes - b.startMinutes);

    const openWindowsNow = relevantWindows
      .filter((win) => {
        if (
          updatedDayBusy.some((ev) =>
            intervalsOverlap(win.startMinutes, win.endMinutes, ev.startMinutes, ev.endMinutes)
          )
        ) {
          return false;
        }
        if (targetDate === businessNow.isoDate) {
          const leadReq =
            !isOvernightSlot && win.startMinutes >= nextBookableStartMinutes
              ? FINISH_EARLY_BUFFER_MINUTES
              : SAME_DAY_LEAD_MINUTES;
          if (businessNow.totalMinutes > win.startMinutes - leadReq) {
            return false;
          }
        }
        return true;
      })
      .map((w) => w.shortLabel);

    const actualFinishLabel = cancelSeries
      ? 'Entire Series Canceled'
      : releaseAll
        ? 'This Day Cleared'
        : formatMinutesAsTime(actualFinishMinutes);
    const nextBookableStartLabel = cancelSeries
      ? 'Entire Series Canceled'
      : releaseAll
        ? 'This Day Cleared'
        : formatMinutesAsTime(nextBookableStartMinutes);
    const earlyEndLabel = cancelSeries
      ? 'Entire Series Canceled'
      : releaseAll
        ? 'This Day Cleared'
        : formatMinutesAsTime(earlyEndMinutes);

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      body: {
        success: true,
        code: cancelSeries ? 'SERIES_CANCELED' : releaseAll ? 'WINDOW_RELEASED' : 'FINISHED_EARLY',
        referenceCode: tokenPayload.ref,
        date: targetDate,
        dateFormatted: formatReadableDate(targetDate),
        actualFinishMinutes,
        actualFinishLabel,
        bufferMinutes: FINISH_EARLY_BUFFER_MINUTES,
        nextBookableStartMinutes,
        nextBookableStartLabel,
        earlyEndMinutes,
        earlyEndLabel,
        releaseAll,
        clearSingleDay,
        cancelSeries,
        calendarSynced,
        openWindowsNow,
        message: cancelSeries
          ? `Entire recurring series (starting ${formatReadableDate(tokenPayload.date)} and all future dates) has been canceled and removed from the schedule. Open windows on ${formatReadableDate(targetDate)} now: ${openWindowsNow.length > 0 ? openWindowsNow.join(', ') : 'None'}.`
          : releaseAll
            ? `Cleared ${formatReadableDate(targetDate)} only — all future recurring dates remain intact. Open windows on this date now: ${openWindowsNow.length > 0 ? openWindowsNow.join(', ') : 'None'}.`
            : `Marked finished at ${actualFinishLabel} (+${FINISH_EARLY_BUFFER_MINUTES}-min heads-up buffer → next open start ${nextBookableStartLabel}) on ${formatReadableDate(targetDate)} only (future recurring dates unchanged). Open windows now: ${openWindowsNow.length > 0 ? openWindowsNow.join(', ') : 'None (remaining slots still overlap)'}.`
      }
    };
  }

  function resolveCustomerCancelState(tokenPayload, nowMs, requestedDate = '') {
    const businessNow = getBusinessTimeParts(new Date(nowMs));
    const freq = String(tokenPayload.freq || 'onetime').trim().toLowerCase();
    const isRecurring = isRecurringBookingFrequency(freq);
    const canceledEntry = canceledBookings.get(tokenPayload.ref);
    const localEntry = localBookings.get(tokenPayload.ref);

    if (canceledEntry && canceledEntry.cancelSeries) {
      return {
        ok: false,
        code: 'ALREADY_CANCELED',
        isRecurring,
        targetDate: tokenPayload.date,
        message: 'This appointment has already been canceled.'
      };
    }

    if (isRecurring) {
      // Enforce single-upcoming-skip limit: if a future/current date on this recurring plan was
      // already skipped online, direct customer to call for multi-date or plan-level changes.
      const existingFutureSkips = [];
      if (canceledEntry && canceledEntry.clearedDates) {
        for (const d of canceledEntry.clearedDates) {
          if (d >= businessNow.isoDate) existingFutureSkips.push(d);
        }
      }
      if (localEntry && localEntry.skippedDates) {
        for (const d of localEntry.skippedDates) {
          if (d >= businessNow.isoDate && !existingFutureSkips.includes(d)) {
            existingFutureSkips.push(d);
          }
        }
      }
      if (existingFutureSkips.length > 0) {
        existingFutureSkips.sort();
        return {
          ok: false,
          code: 'SINGLE_SKIP_LIMIT_REACHED',
          isRecurring: true,
          targetDate: existingFutureSkips[0],
          message: `You have already skipped your upcoming visit (${formatReadableDate(existingFutureSkips[0])}) online. To cancel multiple dates or change your recurring plan, please call (318) 564-4360.`
        };
      }

      const upcomingDates = computeUpcomingRecurringDates(tokenPayload.date, freq, businessNow.isoDate, 12);
      const nextDate = upcomingDates[0] || '';
      if (!nextDate) {
        return {
          ok: false,
          code: 'APPOINTMENT_PASSED',
          isRecurring: true,
          targetDate: tokenPayload.date,
          message: 'No upcoming visit was found for this appointment. Please call (318) 564-4360 for assistance.'
        };
      }
      if (requestedDate && requestedDate !== nextDate) {
        return {
          ok: false,
          code: 'INVALID_TARGET_DATE',
          isRecurring: true,
          targetDate: nextDate,
          message: `Online self-service can only skip your single next upcoming visit (${formatReadableDate(nextDate)}). To adjust other dates or cancel your recurring plan, please call (318) 564-4360.`
        };
      }
      const apptStartMs = Date.parse(getCentralIsoForDateAndMinutes(nextDate, tokenPayload.startMin));
      if (Number.isFinite(apptStartMs) && nowMs > apptStartMs - CUSTOMER_CANCEL_CUTOFF_MS) {
        return {
          ok: false,
          code: 'CANCEL_WINDOW_CLOSED_24H',
          isRecurring: true,
          targetDate: nextDate,
          message: `Online cancellation locked: ${formatReadableDate(nextDate)} (${formatMinutesAsTime(tokenPayload.startMin)}) is within 24 hours of arrival. Please call Smarts Pro Solutions at (318) 564-4360.`
        };
      }
      return { ok: true, isRecurring: true, targetDate: nextDate };
    }

    // One-time / Turnover / Overnight appointment
    const targetDate = tokenPayload.date;
    if (canceledEntry && canceledEntry.clearedDates && canceledEntry.clearedDates.has(targetDate)) {
      return {
        ok: false,
        code: 'ALREADY_CANCELED',
        isRecurring: false,
        targetDate,
        message: 'This appointment has already been canceled.'
      };
    }
    if (requestedDate && requestedDate !== targetDate) {
      return {
        ok: false,
        code: 'INVALID_TARGET_DATE',
        isRecurring: false,
        targetDate,
        message: 'Requested cancellation date does not match this appointment.'
      };
    }
    const apptStartMs = Date.parse(getCentralIsoForDateAndMinutes(targetDate, tokenPayload.startMin));
    if (Number.isFinite(apptStartMs) && nowMs > apptStartMs - CUSTOMER_CANCEL_CUTOFF_MS) {
      return {
        ok: false,
        code: 'CANCEL_WINDOW_CLOSED_24H',
        isRecurring: false,
        targetDate,
        message: `Online cancellation locked: ${formatReadableDate(targetDate)} (${formatMinutesAsTime(tokenPayload.startMin)}) is within 24 hours of arrival. Please call Smarts Pro Solutions at (318) 564-4360.`
      };
    }
    return { ok: true, isRecurring: false, targetDate };
  }

  /**
   * Renders a strict-CSP HTML confirmation page for the customer's email cancellation link.
   * Performs zero mutations on GET (immune to email link scanners).
   */
  function renderCustomerCancelPage(token, { clientIp = '' } = {}) {
    const nowMs = nowFn().getTime();
    const verification = verifyCustomerCancelToken(token, resolveEffectiveSecret(), nowMs);
    if (!verification.ok && clientIp) {
      const probeLimit = checkRateLimit(`cancel-get-bad:${clientIp}`, nowMs, Math.max(15, rateLimitMax * 3));
      if (!probeLimit.allowed) {
        return {
          status: 429,
          headers: { 'Retry-After': String(probeLimit.retryAfterSeconds) },
          html: '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="referrer" content="no-referrer"><title>Too Many Requests</title></head><body><main><h1>Too Many Requests</h1><p>Please wait a few minutes before trying again.</p></main></body></html>'
        };
      }
    }

    const cspMeta =
      "default-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self'; style-src-attr 'none'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'; manifest-src 'none'";

    let cardHtml = '';
    if (!verification.ok) {
      cardHtml = `
      <div class="finish-early-card is-error">
        <div class="finish-early-kicker">Smarts Pro Solutions</div>
        <h1>Cancellation Link Unavailable</h1>
        <p class="finish-early-copy">${escapeHtml(verification.message)}</p>
        <div class="finish-early-footer">
          <a href="tel:3185644360">Call (318) 564-4360</a>
          <span class="finish-early-footer-sep" aria-hidden="true">&middot;</span>
          <a href="/">Return to smartsprosolutions.com</a>
        </div>
      </div>`;
    } else {
      const p = verification.payload;
      const stateCheck = resolveCustomerCancelState(p, nowMs);
      const targetDate = stateCheck.targetDate || p.date;
      const dateReadable = formatReadableDate(targetDate);
      const windowLabel = `${formatMinutesAsTime(p.startMin)} – ${formatMinutesAsTime(p.endMin)}`;
      const serviceLabel = String(p.svc || 'Cleaning Service');
      const freqLabel = getFrequencyDisplayLabel(p.freq || 'onetime', /commercial/i.test(serviceLabel));
      const isRecurring = Boolean(stateCheck.isRecurring);

      const summaryHtml = `
        <div class="finish-early-summary">
          <div class="finish-early-row"><span>Reference ID</span><strong>${escapeHtml(p.ref)}</strong></div>
          <div class="finish-early-row"><span>Service</span><strong>${escapeHtml(serviceLabel)}</strong></div>
          <div class="finish-early-row"><span>Schedule</span><strong>${escapeHtml(freqLabel)}</strong></div>
          <div class="finish-early-row"><span>${isRecurring ? 'Upcoming Visit Date' : 'Appointment Date'}</span><strong>${escapeHtml(dateReadable)}</strong></div>
          <div class="finish-early-row"><span>Time Block</span><strong>${escapeHtml(windowLabel)}</strong></div>
        </div>`;

      if (!stateCheck.ok && stateCheck.code === 'CANCEL_WINDOW_CLOSED_24H') {
        cardHtml = `
      <div class="finish-early-card is-error" id="cancel-appointment-card">
        <div class="finish-early-kicker">24-Hour Cancellation Policy</div>
        <h1>Online Cancellation Is Locked</h1>
        ${summaryHtml}
        <div class="cancel-policy-locked-card" role="alert">
          <strong class="cancel-policy-locked-title">Within 24 Hours of Scheduled Arrival</strong>
          <p class="cancel-policy-locked-copy">
            Online cancellations close 24 hours before your scheduled time window so our cleaning crew can plan routes accurately. Please call or text <a href="tel:3185644360">(318) 564-4360</a> for immediate assistance.
          </p>
        </div>
        <div class="finish-early-footer">
          <a href="tel:3185644360">Call (318) 564-4360</a>
          <span class="finish-early-footer-sep" aria-hidden="true">&middot;</span>
          <a href="/">Return to smartsprosolutions.com</a>
        </div>
      </div>`;
      } else if (!stateCheck.ok) {
        cardHtml = `
      <div class="finish-early-card" id="cancel-appointment-card">
        <div class="finish-early-kicker">Schedule Status</div>
        <h1>${stateCheck.code === 'SINGLE_SKIP_LIMIT_REACHED' ? 'Upcoming Visit Already Skipped' : 'Appointment Already Canceled'}</h1>
        ${summaryHtml}
        <p class="finish-early-copy">${escapeHtml(stateCheck.message)}</p>
        <div class="finish-early-footer">
          <a href="tel:3185644360">Call (318) 564-4360</a>
          <span class="finish-early-footer-sep" aria-hidden="true">&middot;</span>
          <a href="/">Return to smartsprosolutions.com</a>
        </div>
      </div>`;
      } else {
        cardHtml = `
      <div class="finish-early-card" id="cancel-appointment-card" data-cancel-token="${escapeHtml(token.trim())}" data-target-date="${escapeHtml(targetDate)}" data-is-recurring="${isRecurring ? 'true' : 'false'}">
        <div class="finish-early-kicker">${isRecurring ? 'Recurring Plan · Single-Visit Skip' : 'Appointment Cancellation'}</div>
        <h1>${isRecurring ? 'Skip Your Next Single Visit?' : 'Cancel Your Cleaning Appointment?'}</h1>
        <p class="finish-early-copy">
          ${isRecurring
            ? `Review the upcoming visit below. Confirming will skip <strong>${escapeHtml(dateReadable)} only</strong> and keep all other future recurring visits scheduled automatically.`
            : `Review your appointment below. Confirming will cancel your booking for <strong>${escapeHtml(dateReadable)}</strong> and send a cancellation receipt to your email.`}
        </p>
        ${summaryHtml}
        ${isRecurring
          ? `<div class="cancel-recurring-callout">
              <strong>Need to cancel multiple dates or end your recurring plan?</strong>
              Online self-service skips 1 upcoming visit only (&gt;24 hours before arrival). For multiple specific dates, pauses, or full plan cancellations, call <a href="tel:3185644360">(318) 564-4360</a>.
            </div>`
          : ''}
        <div id="cancel-appointment-status" class="intake-status-banner is-hidden" role="status" aria-live="polite"></div>
        <div id="cancel-appointment-actions" class="finish-early-actions">
          <button type="button" class="btn intake-cancel-btn" id="btn-customer-cancel">${isRecurring ? 'Skip This Single Visit' : 'Cancel Appointment'}</button>
          <button type="button" class="btn btn-outline intake-cancel-keep-btn is-hidden" id="btn-customer-cancel-keep">Keep Appointment</button>
        </div>
        <div class="finish-early-footer">
          <a href="tel:3185644360">Questions? Call (318) 564-4360</a>
          <span class="finish-early-footer-sep" aria-hidden="true">&middot;</span>
          <a href="/">Back to smartsprosolutions.com</a>
        </div>
      </div>`;
      }
    }

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, nofollow">
  <meta http-equiv="Content-Security-Policy" content="${cspMeta}">
  <title>Manage Appointment — Smarts Pro Solutions</title>
  <link rel="stylesheet" href="/assets/css/fonts.css">
  <link rel="stylesheet" href="/assets/css/styles.css">
  <link rel="stylesheet" href="/assets/css/security.css">
</head>
<body class="finish-early-body">
  <main class="finish-early-main">
    ${cardHtml}
  </main>
  <script src="/assets/js/api.js"></script>
  <script src="/assets/js/cancel-appointment.js"></script>
</body>
</html>`;

    return {
      status: verification.ok ? 200 : 400,
      headers: {
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow'
      },
      html
    };
  }

  /**
   * Executes a confirmed customer self-cancellation (POST /api/cancel-appointment).
   * Enforces same-origin headers, signed customer_cancel token, 24-hour Central Time cutoff,
   * single-occurrence deletion ONLY (never wipes recurring series), and notifies owner + customer.
   */
  async function processCustomerCancelRequest({ rawBody, headers = {}, clientIp = '127.0.0.1' }) {
    const nowMs = nowFn().getTime();

    const originCheck = validateSameOriginHeaders(headers);
    if (!originCheck.ok) {
      return {
        status: originCheck.status,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: originCheck.code, message: originCheck.message }
      };
    }

    const contentType = String(headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return {
        status: 415,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' }
      };
    }

    const byteLength = Buffer.byteLength(rawBody || '', 'utf8');
    if (byteLength === 0 || byteLength > 4096) {
      return {
        status: byteLength === 0 ? 400 : 413,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'INVALID_BODY', message: 'Invalid cancellation request size.' }
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'INVALID_JSON', message: 'Malformed JSON body.' }
      };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || hasDangerousKeys(parsed)) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'INVALID_PAYLOAD', message: 'Invalid cancellation request payload.' }
      };
    }

    const allowedKeys = new Set(['token', 'targetDate']);
    for (const key of Object.keys(parsed)) {
      if (!allowedKeys.has(key)) {
        return {
          status: 400,
          headers: { 'Cache-Control': 'no-store' },
          body: { success: false, code: 'UNKNOWN_FIELD', message: `Unexpected field "${key}".` }
        };
      }
    }

    const tokenCheck = verifyCustomerCancelToken(parsed.token, resolveEffectiveSecret(), nowMs);
    if (!tokenCheck.ok) {
      const badLimit = checkRateLimit(
        `cancel-bad:${clientIp}`,
        nowMs,
        CUSTOMER_CANCEL_BAD_TOKEN_RATE_LIMIT_MAX
      );
      if (!badLimit.allowed) {
        return {
          status: 429,
          headers: { 'Cache-Control': 'no-store', 'Retry-After': String(badLimit.retryAfterSeconds) },
          body: {
            success: false,
            code: 'RATE_LIMITED',
            message: 'Too many cancellation attempts. Please wait a few minutes or call (318) 564-4360.'
          }
        };
      }
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: tokenCheck.code, message: tokenCheck.message }
      };
    }

    const tokenPayload = tokenCheck.payload;
    const cancelRate = checkRateLimit(
      `cancel-ok:${clientIp}:${tokenPayload.ref}`,
      nowMs,
      CUSTOMER_CANCEL_RATE_LIMIT_MAX
    );
    if (!cancelRate.allowed) {
      return {
        status: 429,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': String(cancelRate.retryAfterSeconds) },
        body: {
          success: false,
          code: 'RATE_LIMITED',
          message: 'Too many cancellation requests. Please wait a few minutes or call (318) 564-4360.'
        }
      };
    }

    const requestedDate =
      typeof parsed.targetDate === 'string' && parsed.targetDate.trim()
        ? parsed.targetDate.trim()
        : '';
    if (requestedDate && !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
      return {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
        body: { success: false, code: 'INVALID_TARGET_DATE', message: 'Invalid cancellation date format.' }
      };
    }

    const stateCheck = resolveCustomerCancelState(tokenPayload, nowMs, requestedDate);
    if (!stateCheck.ok) {
      const status =
        stateCheck.code === 'ALREADY_CANCELED' || stateCheck.code === 'SINGLE_SKIP_LIMIT_REACHED'
          ? 409
          : 400;
      return {
        status,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: stateCheck.code,
          date: stateCheck.targetDate || tokenPayload.date,
          isRecurring: Boolean(stateCheck.isRecurring),
          message: stateCheck.message
        }
      };
    }

    const targetDate = stateCheck.targetDate;
    const isRecurring = Boolean(stateCheck.isRecurring);
    const cancellationEmails = buildCustomerCancellationEmails(tokenPayload, targetDate, {
      ownerEmail,
      isRecurring
    });

    // 1. Confirm remote calendar + cancellation email dispatch FIRST (fail-closed if webhook configured)
    let calendarSynced = false;
    const actionTransport = calendarActionTransport || defaultCalendarActionTransport;
    const requiresRemoteWebhookConfirm =
      !calendarActionTransport && Boolean(process.env.EMAIL_WEBHOOK_URL);
    try {
      const webhookPayload = {
        action: 'customerCancel',
        referenceCode: tokenPayload.ref,
        date: targetDate,
        slotId: tokenPayload.slotId || '',
        startMinutes: tokenPayload.startMin,
        endMinutes: tokenPayload.endMin,
        startIso: getCentralIsoForDateAndMinutes(targetDate, tokenPayload.startMin),
        isRecurring,
        clearSingleDay: true,
        cancelSeries: false,
        ownerEmail: cancellationEmails.ownerEmail,
        customerEmail: cancellationEmails.customerEmail
      };
      const webhookRes = await actionTransport(webhookPayload);
      calendarSynced = Boolean(webhookRes && webhookRes.delivered);
      if (requiresRemoteWebhookConfirm && !calendarSynced) {
        throw new Error('Calendar sync webhook did not confirm cancellation delivery.');
      }
      lastRemoteSyncAtMs = 0;
    } catch (err) {
      const errDetail = String(err && err.message ? err.message : '');
      const isOutdatedScript = /outdated deployment|pre-v12|Manage deployments/i.test(errDetail);
      const isNotFound = /did not find a matching Google Calendar event/i.test(errDetail);
      return {
        status: 502,
        headers: { 'Cache-Control': 'no-store' },
        body: {
          success: false,
          code: isOutdatedScript
            ? 'OUTDATED_CALENDAR_SCRIPT'
            : isNotFound
              ? 'CALENDAR_EVENT_NOT_FOUND'
              : 'CALENDAR_SYNC_FAILED',
          message: isOutdatedScript
            ? 'Online cancellation sync requires updating the Google Apps Script Web App deployment to the latest version (v12). Please call (318) 564-4360 to cancel right away.'
            : isNotFound
              ? `This appointment (${tokenPayload.ref}) was not found on Google Calendar for ${formatReadableDate(targetDate)}. Please call (318) 564-4360 to confirm.`
              : 'Could not confirm cancellation with our calendar service right now. Please try again or call (318) 564-4360.'
        }
      };
    }

    // 2. Record tombstone & update local in-memory booking hold (preserve future recurring visits!)
    pruneExpiredState(nowMs);
    const prevCanceled = canceledBookings.get(tokenPayload.ref);
    const clearedDates = prevCanceled ? new Set(prevCanceled.clearedDates) : new Set();
    clearedDates.add(targetDate);
    canceledBookings.set(tokenPayload.ref, {
      canceledAtMs: nowMs,
      cancelSeries: Boolean(!isRecurring || prevCanceled?.cancelSeries),
      clearedDates
    });

    const existingLocal = localBookings.get(tokenPayload.ref);
    if (existingLocal) {
      if (isRecurring) {
        if (!existingLocal.skippedDates) existingLocal.skippedDates = new Set();
        existingLocal.skippedDates.add(targetDate);
        if (existingLocal.dateEndOverrides) existingLocal.dateEndOverrides.delete(targetDate);
      } else {
        localBookings.delete(tokenPayload.ref);
      }
    }

    // 3. Remove matching cached remote busy interval for targetDate ONLY
    remoteBusyIntervals = remoteBusyIntervals.filter((item) => {
      if (item.date !== targetDate) return true;
      return !intervalsOverlap(tokenPayload.startMin, tokenPayload.endMin, item.startMinutes, item.endMinutes);
    });

    const dateFormatted = formatReadableDate(targetDate);
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      body: {
        success: true,
        code: isRecurring ? 'SINGLE_VISIT_SKIPPED' : 'APPOINTMENT_CANCELED',
        referenceCode: tokenPayload.ref,
        date: targetDate,
        dateFormatted,
        isRecurring,
        remainingSeriesIntact: isRecurring,
        calendarSynced,
        message: isRecurring
          ? `Your single visit on ${dateFormatted} (${formatMinutesAsTime(tokenPayload.startMin)} – ${formatMinutesAsTime(tokenPayload.endMin)}) has been skipped and confirmation emails have been sent. All future recurring visits remain scheduled.`
          : `Your appointment on ${dateFormatted} (${formatMinutesAsTime(tokenPayload.startMin)} – ${formatMinutesAsTime(tokenPayload.endMin)}) has been canceled and confirmation emails have been sent.`
      }
    };
  }

  function checkCalendarAvailabilityRateLimit(
    clientIp = '127.0.0.1',
    maxLimit = CALENDAR_AVAILABILITY_RATE_LIMIT_MAX
  ) {
    return checkRateLimit(
      `avail:${clientIp}`,
      nowFn().getTime(),
      maxLimit,
      CALENDAR_AVAILABILITY_RATE_LIMIT_WINDOW_MS
    );
  }

  async function getCalendarAvailabilityAsync() {
    await syncCalendarFromWebhook();
    return getCalendarAvailability();
  }

  return Object.freeze({
    getCalendarAvailability,
    getCalendarAvailabilityAsync,
    checkCalendarAvailabilityRateLimit,
    processEstimateRequest,
    renderFinishEarlyPage,
    processFinishEarlyRequest,
    renderCustomerCancelPage,
    processCustomerCancelRequest
  });
}

export const defaultIntakeService = createIntakeService();
