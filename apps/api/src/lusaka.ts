/** CaseDesk's working time zone: reports, daily logs and Drive folders use it. */
export const TIME_ZONE = 'Africa/Lusaka';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const parts = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** A moment's calendar fields in Lusaka, zero-padded. */
export function lusaka(date: Date) {
  const get = (type: string) =>
    parts.formatToParts(date).find((part) => part.type === type)!.value;
  const month = get('month');
  return {
    year: get('year'),
    month,
    /** "12 December": sorts by month number, reads by name. */
    monthFolder: `${month} ${MONTHS[Number(month) - 1]}`,
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    date: `${get('year')}-${month}-${get('day')}`,
  };
}
