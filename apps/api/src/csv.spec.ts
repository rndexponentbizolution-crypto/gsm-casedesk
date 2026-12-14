import { toCsv } from './app.service';

describe('CSV exports', () => {
  it.each([
    '=HYPERLINK("http://x")',
    '+SUM(1)',
    '-2+3',
    '@cmd',
    ' =1+1',
    '\t=1',
  ])('makes %j plain text', (value) => {
    expect(toCsv([[value]])).toBe(`"'${value.replaceAll('"', '""')}"`);
  });

  it.each(['+260971234567', '-12.5', 'Lusaka', '', '2026-12-03'])(
    'leaves %j alone',
    (value) => {
      expect(toCsv([[value]])).toBe(`"${value}"`);
    },
  );
});
