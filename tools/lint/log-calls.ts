import { relative } from 'node:path';
import type { Rule, Scope } from 'eslint';

const message = 'Log with `log.info(code, fields)`. Free text can carry patient data.';
const mayWrite = /^(?:packages\/logger|tools)\//;

const stream = '/^std(?:out|err)$/';
const consoleModule = '/^(?:node:)?console$/';
const processModule = '/^(?:node:)?process$/';
const member = (object: string, property: string): string =>
  `MemberExpression${object}:matches([property.name=${property}], [property.value=${property}])`;

/** The ways to the output streams that the syntax alone shows. */
const writes = [
  member('[object.name="process"]', stream),
  member('[object.property.name="process"]', stream),
  member('[object.name=/^global(?:This)?$/]', '/^console$/'),
  `VariableDeclarator[init.name="process"] > ObjectPattern > Property[key.name=${stream}]`,
  `ImportDeclaration[source.value=${processModule}] > ImportSpecifier[imported.name=${stream}]`,
  `ImportDeclaration[source.value=${consoleModule}]`,
].join(', ');

/** Refuses a write to the console or to an output stream outside the logger and the tools. */
export const logCalls = (root: string): Rule.RuleModule => ({
  meta: { type: 'problem', schema: [] },
  create(context) {
    if (mayWrite.test(relative(root, context.filename).replaceAll('\\', '/'))) return {};
    return {
      [writes](node: Rule.Node) {
        context.report({ node, message });
      },
      'Program:exit'() {
        const { globalScope } = context.sourceCode.scopeManager;
        for (const { identifier } of globalScope ? globalReferences(globalScope, 'console') : []) {
          context.report({ node: identifier, message });
        }
      },
    };
  },
});

/** The uses of a global, and not of a variable of the file that has the same name. */
function globalReferences(scope: Scope.Scope, name: string): Scope.Reference[] {
  const declared = scope.set.get(name);
  return [
    ...scope.through.filter(({ identifier }) => identifier.name === name),
    ...(declared?.defs.length === 0 ? declared.references : []),
  ];
}
