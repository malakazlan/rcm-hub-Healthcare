/** The reserved start of every invented member number. */
export const MARKER = 'ZZSYN';

const memberNumber = new RegExp(`^${MARKER}[0-9]{9}$`);

export const isSynthetic = (value: string): boolean => memberNumber.test(value);
