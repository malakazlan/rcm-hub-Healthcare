declare const brand: unique symbol;

/**
 * A plain date, `YYYY-MM-DD`, from 2000-01-01 to 2100-12-31. It has no zone and is no
 * instant: which date an instant falls on is the database's to say (record 038).
 */
export type Day = string & { readonly [brand]: 'day' };

const form = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const msOfADay = 86_400_000;

/** Which day it is, counted from 1970-01-01. In UTC every day is as long as another. */
const numberOf = (day: Day): number => {
  const [year = NaN, month = NaN, date = NaN] = day.split('-').map(Number);
  return Date.UTC(year, month - 1, date) / msOfADay;
};

const dayOf = (number: number): Day => {
  const moment = new Date(number * msOfADay);
  // An invalid date has no text; a year of more than four digits is not of the form.
  return parseDay(Number.isNaN(moment.getTime()) ? '' : moment.toISOString().slice(0, 10));
};

export function isDay(value: unknown): value is Day {
  if (typeof value !== 'string') return false;
  const [, year = '', month = '', date = ''] = form.exec(value) ?? [];
  if (year < '2000' || year > '2100') return false;
  // A date that the calendar does not have comes back as another one.
  const moment = new Date(Date.UTC(Number(year), Number(month) - 1, Number(date)));
  return moment.toISOString().slice(0, 10) === value;
}

/** Reads a day, or refuses with a `RangeError` that does not repeat what was given. */
export function parseDay(text: string): Day {
  if (!isDay(text)) throw new RangeError('not a date from 2000-01-01 to 2100-12-31 as YYYY-MM-DD');
  return text;
}

/** The day so many days later, or earlier with a negative count. */
export function addDays(day: Day, count: number): Day {
  if (!Number.isSafeInteger(count)) throw new RangeError('days are counted in whole numbers');
  return dayOf(numberOf(day) + count);
}

/** How many days `to` is after `from`; negative when it is before. */
export const daysBetween = (from: Day, to: Day): number => numberOf(to) - numberOf(from);

/** For a sort, the earliest first. */
export const compareDays = (one: Day, other: Day): -1 | 0 | 1 =>
  one < other ? -1 : one > other ? 1 : 0;

/** 1 is Monday and 7 is Sunday. Day 0, 1970-01-01, was a Thursday, 4. */
export const weekdayOf = (day: Day): number => ((numberOf(day) + 3) % 7) + 1;

/** The month as `YYYY-MM`. */
export const monthOf = (day: Day): string => day.slice(0, 7);

export function lastDayOfMonth(day: Day): Day {
  const [year = NaN, month = NaN] = day.split('-').map(Number);
  // Day 0 of the next month.
  return dayOf(Date.UTC(year, month, 0) / msOfADay);
}
