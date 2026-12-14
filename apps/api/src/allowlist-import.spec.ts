import { blockAfter } from './unregistered';
import {
  MAX_IMPORT_ROWS,
  normaliseImportPhone,
  parseCsv,
  readAllowlistCsv,
} from './allowlist-import';

describe('allowlist CSV', () => {
  it('parses quoted fields, doubled quotes, CRLF, semicolons and a BOM', () => {
    expect(parseCsv('﻿a,"b, c"\r\n"say ""hi""";x\n\nlast')).toEqual([
      ['a', 'b, c'],
      ['say "hi"', 'x'],
      [''],
      ['last'],
    ]);
  });

  it('normalises phone numbers the way people write them', () => {
    const ok = (raw: string) => normaliseImportPhone(raw, '260');
    expect(ok('+260 97 123 4567')).toEqual({ phone: '+260971234567' });
    expect(ok('260971234567')).toEqual({ phone: '+260971234567' });
    expect(ok('00260971234567')).toEqual({ phone: '+260971234567' });
    expect(ok('0971-234-567')).toEqual({ phone: '+260971234567' });
    expect(ok('(097) 123 4567')).toEqual({ phone: '+260971234567' });
    expect(normaliseImportPhone('0971234567', null)).toEqual({
      error: expect.stringMatching(/include the country code/),
    });
    expect(ok('2.60971E+11')).toEqual({
      error: expect.stringMatching(/scientific notation/),
    });
    expect(ok('call me')).toEqual({ error: 'Not a phone number' });
    expect(ok('+12345')).toEqual({
      error: expect.stringMatching(/8 to 15 digits/),
    });
  });

  it('reads a bare list of numbers with no header', () => {
    const { rows, problems } = readAllowlistCsv(
      '0971234567\n0971234568\n',
      '260',
    );
    expect(rows.map((row) => [row.line, row.phone, row.name])).toEqual([
      [1, '+260971234567', null],
      [2, '+260971234568', null],
    ]);
    expect(problems).toEqual([]);
  });

  it('maps named columns in any order and ignores the rest', () => {
    const csv =
      'Region,Notes,MSISDN,Full Name,Employee ID,Store Name,Shop Type\nLusaka,x,0971234567,Mary Banda,E-1,Kabwe Container,Container\n';
    expect(readAllowlistCsv(csv, '260').rows).toEqual([
      {
        line: 2,
        phone: '+260971234567',
        name: 'Mary Banda',
        employeeId: 'E-1',
        region: 'Lusaka',
        storeName: 'Kabwe Container',
        shopType: 'Container',
      },
    ]);
  });

  it('reports bad lines and duplicates by line number, keeping the first', () => {
    const { rows, problems } = readAllowlistCsv(
      'phone\n+260971234567\n\nnope\n260971234567\n,\n',
      '260',
    );
    expect(rows).toHaveLength(1);
    expect(problems).toEqual([
      { line: 4, value: 'nope', reason: 'Not a phone number' },
      {
        line: 5,
        value: '260971234567',
        reason: 'Same number as line 2; skipped',
      },
    ]);
  });

  it('refuses very large files', () => {
    const csv = Array.from(
      { length: MAX_IMPORT_ROWS + 1 },
      (_, i) => `+2609${String(i).padStart(8, '0')}`,
    ).join('\n');
    expect(readAllowlistCsv(csv, '260').tooMany).toBe(true);
  });

  it('blocks after 3 messages unless configured', () => {
    expect(blockAfter({})).toBe(3);
    expect(blockAfter({ UNREGISTERED_BLOCK_AFTER: '5' })).toBe(5);
    expect(blockAfter({ UNREGISTERED_BLOCK_AFTER: 'zero' })).toBe(3);
  });
});
