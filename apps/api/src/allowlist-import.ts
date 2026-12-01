/**
 * Parsing for the field agent allowlist CSV. Pure functions, no database.
 *
 * Accepted files:
 * - one phone number per line, no header; or
 * - a header row naming the columns. Recognised: phone (also "number", "msisdn",
 *   "whatsapp", "mobile"), name, employee id, region/province, store/container,
 *   shop type. Other columns are ignored.
 */

export const MAX_IMPORT_ROWS = 10_000;

export interface ImportRow {
  /** 1-based line in the file, for error messages. */
  line: number;
  phone: string;
  name: string | null;
  employeeId: string | null;
  region: string | null;
  storeName: string | null;
  shopType: string | null;
}

export interface ImportProblem {
  line: number;
  value: string;
  reason: string;
}

/** RFC 4180-style CSV: quoted fields, doubled quotes, CRLF or LF, optional BOM. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const input = text.replace(/^﻿/, '');
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === ',' || char === ';' || char === '\t') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += char;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const COLUMNS: Array<[keyof Omit<ImportRow, 'line'>, RegExp]> = [
  [
    'phone',
    /^(phone|phone ?number|number|msisdn|whats ?app( number)?|mobile( number)?|cell( number)?|contact( number)?|tel(ephone)?( number)?)$/,
  ],
  ['name', /^(name|full ?name|agent( name)?|field agent)$/],
  ['employeeId', /^(employee ?id|emp ?id|staff ?id|employee ?(no|number))$/],
  ['region', /^(region|province)$/],
  [
    'storeName',
    /^(store|store ?name|container|container ?name|shop|shop ?name)$/,
  ],
  ['shopType', /^(shop ?type|store ?type|type)$/],
];

const headerKey = (cell: string) => {
  const label = cell
    .trim()
    .toLowerCase()
    .replace(/[_.-]+/g, ' ')
    .replace(/\s+/g, ' ');
  return COLUMNS.find(([, pattern]) => pattern.test(label))?.[0];
};

/**
 * Turns a phone number as people write it into E.164 ("+260971234567").
 * Local numbers starting with 0 take `countryCode`. Returns an error message instead
 * when the value can't be a phone number.
 */
export function normaliseImportPhone(
  raw: string,
  countryCode: string | null,
): { phone: string } | { error: string } {
  const value = raw.trim();
  if (/^\d(\.\d+)?e\+?\d+$/i.test(value))
    return {
      error:
        'Looks like a spreadsheet turned the number into scientific notation; format the column as text',
    };
  let digits = value.replace(/[\s().-]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (!/^\+?\d+$/.test(digits)) return { error: 'Not a phone number' };
  if (!digits.startsWith('+')) {
    if (digits.startsWith('0')) {
      if (!countryCode)
        return {
          error: 'Local number: include the country code, e.g. +260971234567',
        };
      digits = `+${countryCode}${digits.slice(1)}`;
    } else digits = `+${digits}`;
  }
  if (!/^\+\d{8,15}$/.test(digits))
    return { error: 'Must have 8 to 15 digits including the country code' };
  return { phone: digits };
}

const clean = (value: string | undefined, max: number) => {
  const text = value?.trim();
  return text ? text.slice(0, max) : null;
};

/** Reads the CSV into rows and per-line problems. Duplicates keep the first line. */
export function readAllowlistCsv(
  text: string,
  countryCode: string | null,
): { rows: ImportRow[]; problems: ImportProblem[]; tooMany: boolean } {
  const table = parseCsv(text)
    .map((cells, index) => ({ cells, line: index + 1 }))
    .filter(({ cells }) => cells.some((cell) => cell.trim()));
  if (!table.length) return { rows: [], problems: [], tooMany: false };

  // A header row is one that names a phone column.
  const keys = table[0].cells.map(headerKey);
  const hasHeader = keys.includes('phone');
  const columns = hasHeader ? keys : (['phone', 'name'] as const);
  const body = hasHeader ? table.slice(1) : table;
  if (body.length > MAX_IMPORT_ROWS)
    return { rows: [], problems: [], tooMany: true };

  const at = (cells: string[], key: string) => {
    const index = (columns as readonly (string | undefined)[]).indexOf(key);
    return index >= 0 ? cells[index] : undefined;
  };
  const rows: ImportRow[] = [];
  const problems: ImportProblem[] = [];
  const seen = new Map<string, number>();
  for (const { cells, line } of body) {
    const raw = at(cells, 'phone') ?? '';
    if (!raw.trim()) {
      problems.push({
        line,
        value: cells.join(', ').slice(0, 60),
        reason: 'No phone number',
      });
      continue;
    }
    const result = normaliseImportPhone(raw, countryCode);
    if ('error' in result) {
      problems.push({ line, value: raw.slice(0, 40), reason: result.error });
      continue;
    }
    const first = seen.get(result.phone);
    if (first) {
      problems.push({
        line,
        value: raw.slice(0, 40),
        reason: `Same number as line ${first}; skipped`,
      });
      continue;
    }
    seen.set(result.phone, line);
    rows.push({
      line,
      phone: result.phone,
      name: clean(at(cells, 'name'), 120),
      employeeId: clean(at(cells, 'employeeId'), 40),
      region: clean(at(cells, 'region'), 120),
      storeName: clean(at(cells, 'storeName'), 120),
      shopType: clean(at(cells, 'shopType'), 60),
    });
  }
  return { rows, problems, tooMany: false };
}
