const test = require('node:test');
const assert = require('node:assert/strict');
const { stripPii, sanitizeTurnInput, passesLuhn } = require('../src/pii');

test('stripPii redacts emails, Indian & international phone numbers, and WhatsApp numbers', () => {
  const emailRes = stripPii('Please reply to devotee.ram@gmail.com about my karma.');
  assert.equal(emailRes.text, 'Please reply to [REDACTED_EMAIL] about my karma.');
  assert.equal(emailRes.redactedCount, 1);
  assert.deepEqual(emailRes.types, ['email']);

  const phoneCases = [
    ['Call me on +91 98765 43210 for guidance', 'Call me on [REDACTED_PHONE] for guidance'],
    ['My number is 9876543210 and I feel anxious', 'My number is [REDACTED_PHONE] and I feel anxious'],
    ['WhatsApp 098765-43210 please', 'WhatsApp [REDACTED_PHONE] please'],
    ['Reach me at +1 (415) 555-2671 anytime', 'Reach me at [REDACTED_PHONE] anytime'],
    ['My US phone is (415) 555-2671 today', 'My US phone is [REDACTED_PHONE] today'],
    ['Call me at 040-23456789 regarding this', 'Call me at [REDACTED_PHONE] regarding this'],
    ['My mobile (9876543210) is always on', 'My mobile ([REDACTED_PHONE]) is always on'],
  ];
  for (const [input, expected] of phoneCases) {
    const out = stripPii(input);
    assert.equal(out.text, expected, `Failed for: ${input}`);
    assert.ok(out.types.includes('phone'));
  }
});

test('stripPii redacts Luhn-valid payment cards, Aadhaar, PAN, SSN, bank accounts, and IFSC codes', () => {
  // Valid Luhn test card (4532-0151-1283-0366)
  assert.equal(passesLuhn('4532015112830366'), true);
  const cardRes = stripPii('My Visa card 4532-0151-1283-0366 was charged twice.');
  assert.equal(cardRes.text, 'My Visa card [REDACTED_CARD] was charged twice.');
  assert.deepEqual(cardRes.types, ['card']);

  // Formatted Aadhaar (4-4-4) and labeled 12-digit Aadhaar
  const aadhaar1 = stripPii('My ID is 2345 6789 0123 in Hyderabad.');
  assert.equal(aadhaar1.text, 'My ID is [REDACTED_ID] in Hyderabad.');
  const aadhaar2 = stripPii('My Aadhaar number is 234567890123.');
  assert.equal(aadhaar2.text, 'My Aadhaar number is [REDACTED_ID].');

  // Indian PAN (uppercase standalone and lowercase when labeled)
  const pan1 = stripPii('Tax issue with ABCDE1234F in office.');
  assert.equal(pan1.text, 'Tax issue with [REDACTED_ID] in office.');
  const pan2 = stripPii('My PAN is abcde1234f.');
  assert.equal(pan2.text, 'My PAN is [REDACTED_ID].');

  // US SSN
  const ssn = stripPii('SSN 123-45-6789 was leaked.');
  assert.equal(ssn.text, 'SSN [REDACTED_ID] was leaked.');

  // Bank account & IFSC
  const bank = stripPii('My bank account no: 123456789012 and IFSC SBIN0001234.');
  assert.equal(bank.text, 'My bank account no: [REDACTED_BANK_ACCOUNT] and IFSC [REDACTED_BANK_CODE].');
  assert.deepEqual(bank.types, ['bank_account', 'bank_code']);
});

test('stripPii redacts passwords, OTPs, API keys, JWTs, and embedded URL credentials while keeping normal URLs intact', () => {
  const secretRes = stripPii('My password is SuperSecret99! and my OTP is 482910 and key AIzaSyD1234567890abcdefghijk');
  assert.doesNotMatch(secretRes.text, /SuperSecret99|482910|AIzaSy/u);
  assert.equal(secretRes.redactedCount, 3);
  assert.deepEqual(secretRes.types, ['secret']);

  const urlCreds = stripPii('Check https://admin:s3cr3tPass@example.com/private and https://universal-spirituality.in/qa/1234567890');
  assert.equal(
    urlCreds.text,
    'Check https://[REDACTED_CREDENTIAL]@example.com/private and https://universal-spirituality.in/qa/1234567890',
  );
  assert.deepEqual(urlCreds.types, ['credential']);
});

test('stripPii has ZERO false positives on spiritual corpus numbers, scripture refs, dates, and Indic text', () => {
  const safeTexts = [
    'I have broken 100 coconuts for God, chanted 108 names and 1008 sahasranama.',
    'Explain Bhagavad Gita 2.47, Chapter 10.20, and the 18 chapters with 700 verses.',
    'What does Shri Datta Swami say about 84,00,000 births and 8400000 species in 14 worlds?',
    'Between 1947-2026 and on 2026-12-31 or 31/12/2026, how does Pravritti dharma apply?',
    'Read https://universal-spirituality.in/discourse/2026-12-31-karma-phala-tyaga for context.',
    'Explain Parabrahman, Advaita, Dvaita, Vishishtadvaita, Karma Phala Tyaga, and Nivritti.',
    'శ్రీ దత్త స్వామి ప్రకారం కర్మ ఫల త్యాగం అంటే ఏమిటి? (108 శ్లోకాలు)',
  ];
  for (const text of safeTexts) {
    const out = stripPii(text);
    assert.equal(out.text, text, `Unexpected false-positive redaction on: ${text}`);
    assert.equal(out.redactedCount, 0);
    assert.deepEqual(out.types, []);
  }
});

test('sanitizeTurnInput scrubs question, messages, and memory recursively while preserving priorEvidence verbatim', () => {
  const rawPrior = [{
    sourceId: 'qa:42',
    title: 'Peace of Mind',
    excerpt: 'Shri Datta Swami says contact universal-spirituality.org (test@example.com) and chant 108 times.',
    start: 0,
    end: 94,
  }];
  const sanitized = sanitizeTurnInput({
    question: 'My email is user@domain.com and phone +91 98765 43210. How to get peace of mind?',
    context: {
      messages: [
        { role: 'user', content: 'Earlier I shared my Aadhaar 2345 6789 0123.' },
        { role: 'assistant', content: 'According to Shri Datta Swami, detachment brings peace [1].' },
      ],
      memory: {
        topic: 'Stress for user@domain.com',
        userSituation: 'Call 9876543210; work stress',
        preferences: ['brief'],
      },
      priorEvidence: rawPrior,
    },
  });

  assert.equal(sanitized.question, 'My email is [REDACTED_EMAIL] and phone [REDACTED_PHONE]. How to get peace of mind?');
  assert.equal(sanitized.context.messages[0].content, 'Earlier I shared my Aadhaar [REDACTED_ID].');
  assert.equal(sanitized.context.messages[1].content, 'According to Shri Datta Swami, detachment brings peace [1].');
  assert.equal(sanitized.context.memory.topic, 'Stress for [REDACTED_EMAIL]');
  assert.equal(sanitized.context.memory.userSituation, 'Call [REDACTED_PHONE]; work stress');
  assert.deepEqual(sanitized.context.priorEvidence, rawPrior);
  assert.equal(sanitized.pii.redactedCount, 5);
  assert.deepEqual(sanitized.pii.types, ['email', 'id', 'phone']);
});
