// Shared request validation: type checks, required/optional handling,
// length limits and format checks for every write endpoint.

const LIMITS = {
  username: 64,
  fullName: 120,
  password: 128,
  title: 200,
  bankName: 200,
  bankCode: 40,
  financialYear: 20,
  reportType: 80,
  shortText: 300,
  longText: 4000,
  notes: 2000,
  remark: 2000,
  reason: 1000,
  filename: 255,
  search: 200
};

function validate(source, spec) {
  const errors = [];
  const values = {};
  const body = source && typeof source === 'object' ? source : {};

  for (const [field, rules] of Object.entries(spec)) {
    const label = rules.label || field;
    let val = body[field];

    if (rules.type === 'enum') {
      if (val === undefined || val === null || val === '') {
        if (rules.required) errors.push(`${label} is required.`);
        else values[field] = rules.default !== undefined ? rules.default : null;
      } else if (typeof val !== 'string' || !rules.values.includes(val)) {
        errors.push(`Invalid ${label}.`);
      } else {
        values[field] = val;
      }
      continue;
    }

    if (rules.type === 'int') {
      if (val === undefined || val === null || val === '') {
        if (rules.required) errors.push(`${label} is required.`);
        else values[field] = rules.default !== undefined ? rules.default : null;
        continue;
      }
      const n = Number(val);
      if (!Number.isInteger(n) || (rules.min !== undefined && n < rules.min) || (rules.max !== undefined && n > rules.max)) {
        errors.push(`Invalid ${label}.`);
      } else {
        values[field] = n;
      }
      continue;
    }

    if (val === undefined || val === null) val = '';
    if (typeof val !== 'string') {
      errors.push(`${label} must be text.`);
      continue;
    }
    if (rules.trim !== false) val = val.trim();
    if (!val && rules.required) errors.push(`${label} is required.`);
    if (val.length > (rules.max || LIMITS.longText)) {
      errors.push(`${label} is too long (maximum ${rules.max || LIMITS.longText} characters).`);
    }
    if (rules.pattern && val && !rules.pattern.test(val)) {
      errors.push(`${label} has an invalid format.`);
    }
    values[field] = val;
  }

  return { ok: errors.length === 0, errors, values };
}

function passwordError(password) {
  if (typeof password !== 'string') return 'Password must be text.';
  if (password.length < 10) return 'Password must be at least 10 characters long.';
  if (password.length > LIMITS.password) return `Password must be at most ${LIMITS.password} characters long.`;
  // bcrypt only uses the first 72 bytes: without this cap, two different
  // long passwords sharing a 72-byte prefix would both unlock the account.
  if (Buffer.byteLength(password, 'utf8') > 72) return 'Password must be at most 72 bytes long.';
  if (!/[a-z]/.test(password)) return 'Password must contain a lowercase letter.';
  if (!/[A-Z]/.test(password)) return 'Password must contain an uppercase letter.';
  if (!/[0-9]/.test(password)) return 'Password must contain a number.';
  if (!/[^A-Za-z0-9]/.test(password)) return 'Password must contain a special character.';
  return null;
}

// Escapes LIKE wildcards so a search for "100%" doesn't match every row.
// SQL sites using this must append "ESCAPE '\'" to their LIKE clause.
// The term is length-capped so an absurdly long query string can't turn
// every search into an expensive full-table scan.
function likeTerm(value) {
  return `%${String(value || '').slice(0, LIMITS.search).replace(/[\\%_]/g, '\\$&')}%`;
}

module.exports = { validate, passwordError, likeTerm, LIMITS };
