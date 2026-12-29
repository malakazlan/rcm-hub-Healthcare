import { relative } from 'node:path';
import type { Rule } from 'eslint';

const message =
  'The database alone converts an instant (platform.local_date, platform.firm_today). Count days with @rcm/time.';

const timeModule = 'packages/time/';
/** The one file outside that may write an instant in the zone of a firm, for display only. */
const display = 'apps/web/src/show-instant.ts';

const ofADate =
  '/^(?:get|set)(?:Date|Month|FullYear|Hours)$|^get(?:Day|Minutes|TimezoneOffset)$|^toLocale(?:Date|Time)?String$/';
const formatter = '/^DateTimeFormat$/';

/** The uses of a member with such a name, however it is written: read, called or taken out. */
const uses = (name: string): string =>
  [
    `MemberExpression[computed=false][property.name=${name}]`,
    `MemberExpression[computed=true][property.value=${name}]`,
    `MemberExpression[computed=true] > TemplateLiteral.property > TemplateElement[value.cooked=${name}]`,
    `ObjectPattern > Property[key.name=${name}]`,
  ].join(', ');

/**
 * Refuses what reads or writes an instant in a zone outside the time module: the getters and
 * setters of `Date` that follow the machine's zone, and the formatter of dates. It goes by
 * the name of the member, so `toLocaleString` of a number is refused too: `Intl.NumberFormat`
 * writes one.
 */
export const localTime = (root: string): Rule.RuleModule => ({
  meta: { type: 'problem', schema: [] },
  create(context) {
    const path = relative(root, context.filename).replaceAll('\\', '/');
    if (path.startsWith(timeModule)) return {};
    const report = (node: Rule.Node): void => {
      context.report({ node, message });
    };
    return { [uses(ofADate)]: report, ...(path === display ? {} : { [uses(formatter)]: report }) };
  },
});
