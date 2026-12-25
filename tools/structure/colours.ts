import ts from 'typescript';
import names from './css-colours.json' with { type: 'json' };

const literal = new RegExp(
  [
    '#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![\\w-])',
    '(?<![\\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\(',
    `(?<![\\w-])(?:${names.join('|')})(?![\\w-])`,
  ].join('|'),
  'i',
);

/** The lines on which a colour is written: in the values of a style sheet, in the strings of code. */
export function colourLiterals(path: string, text: string): number[] {
  const parts = path.endsWith('.css') ? valuesOf(text) : stringsOf(path, text);
  return parts
    .filter(({ value }) => literal.test(value))
    .map(({ start }) => text.slice(0, start).split('\n').length);
}

interface Part {
  value: string;
  start: number;
}

/** What stands after the colon of a declaration. A selector ends with an opening brace. */
function valuesOf(css: string): Part[] {
  const bare = css.replace(/\/\*.*?\*\//gs, (comment) => comment.replace(/[^\n]/g, ' '));
  return [...bare.matchAll(/:[^:;{}]*(?=[;}])/g)].map((match) => ({
    value: match[0],
    start: match.index,
  }));
}

function stringsOf(path: string, code: string): Part[] {
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const parts: Part[] = [];
  const visit = (node: ts.Node): void => {
    const isText = ts.isStringLiteralLike(node) || ts.isTemplateHead(node);
    if (isText || ts.isTemplateMiddleOrTemplateTail(node)) {
      parts.push({ value: node.text, start: node.getStart(file) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return parts;
}
