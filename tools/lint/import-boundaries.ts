import { dirname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Rule, SourceCode } from 'eslint';
import { layers, ownContract, supportIsForTests, type Kind } from './layers.ts';
import type { WorkspacePackage } from './packages.ts';

const byPath = 'Import another package by its name, not by a path.';
const deep = 'Import a package through its name, never a file inside it.';
const passkeys = 'Only packages/passkey imports the WebAuthn library. Use @rcm/passkey.';
const importerWithoutKind =
  'This package states no kind. Add "rcm": { "kind": "..." } to its package.json; the kinds are in tools/lint/layers.ts.';
const importedWithoutKind =
  'The imported package is unknown or states no kind. Correct the name, or add "rcm": { "kind": "..." } to its package.json.';

/** Every place where a module is named: imports, types included, and exports from elsewhere. */
const moduleNames =
  ':matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression, TSImportType) > Literal.source';

/** What a dynamic import loads, and what any call is given. */
const loaderNames = 'ImportExpression > .source, CallExpression > .arguments';

const passkeyPackage = 'packages/passkey';
const passkeyLibrary = /^@simplewebauthn\/./;

type SyntaxNode = NonNullable<Parameters<SourceCode['getText']>[0]>;

/** The text an expression gives, with a space for each part that only a run would tell. */
function textOf(node: SyntaxNode): string {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : ' ';
  if (node.type === 'TemplateLiteral') {
    const parts = node.expressions.map(textOf);
    return node.quasis.map(({ value }, at) => `${value.cooked ?? ''}${parts[at] ?? ''}`).join('');
  }
  return node.type === 'BinaryExpression' && node.operator === '+'
    ? textOf(node.left) + textOf(node.right)
    : ' ';
}

/** Refuses an import that crosses a boundary of `layers.ts`. */
export function importBoundaries(root: string, packages: WorkspacePackage[]): Rule.RuleModule {
  const kinds = new Map<string, Kind | null>(packages.map(({ folder, kind }) => [folder, kind]));
  const folders = new Map(packages.map(({ folder }) => [folder.split('/')[1], folder]));

  return {
    meta: { type: 'problem', schema: [] },
    create(context) {
      const importer = folderOf(root, context.filename);
      // The files at the root configure the tools and belong to no package.
      if (importer === null) return {};
      return {
        [moduleNames](node: Rule.Node) {
          if (node.type !== 'Literal') return;
          const message = refusal(
            importer,
            dirname(context.filename),
            String(node.value),
            /\.test\.tsx?$/.test(context.filename),
          );
          if (message !== null) context.report({ node, message });
        },
        // A name that is put together, or given to `require` in one of its forms.
        [loaderNames](node: Rule.Node) {
          if (node.parent?.type === 'ImportExpression' && node.type === 'Literal') return;
          if (importer !== passkeyPackage && passkeyLibrary.test(textOf(node))) {
            context.report({ node, message: passkeys });
          }
        },
      };
    },
  };

  function refusal(importer: string, from: string, name: string, isTest: boolean): string | null {
    if (/^(?:\.|\/|file:)/.test(name)) {
      const target = fileURLToPath(new URL(name, `${pathToFileURL(from).href}/`));
      return folderOf(root, target) === importer ? null : byPath;
    }
    if (passkeyLibrary.test(name)) return importer === passkeyPackage ? null : passkeys;
    const [, imported, inside] = /^@rcm\/([^/]+)(\/.*)?$/.exec(name) ?? [];
    if (imported === undefined) return null;

    const kind = importer === 'tools' ? 'tool' : kinds.get(importer);
    if (!kind) return importerWithoutKind;
    const target = folders.get(imported) ?? '';
    const targetKind = kinds.get(target);
    if (!targetKind) return importedWithoutKind;

    const isAnothersContract =
      kind === 'web' && targetKind === 'contract' && ownContract[importer] !== target;
    if (targetKind === 'support' && kind !== 'support') {
      // A test of any package may use test support; nothing else of the product may.
      if (!isTest || kind === 'tool') return supportIsForTests;
    } else if (!layers[kind].mayImport.includes(targetKind) || isAnothersContract) {
      return layers[kind].message;
    }
    if (inside === undefined) return null;
    return targetKind === 'context' ? layers.context.message : deep;
  }
}

/** `packages/logger/src/index.ts` belongs to `packages/logger`, and all of `tools/` is one. */
function folderOf(root: string, file: string): string | null {
  const path = relative(root, file).replaceAll('\\', '/');
  return /^(?:tools|(?:apps|packages|workers)\/[^/]+)(?=\/)/.exec(path)?.[0] ?? null;
}
