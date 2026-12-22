/**
 * Lists every value a diagnostics record may show, read from source by the build: fixed log texts, codes, the host's
 * error classes and the agents' tool names. Nothing here is committed; the list belongs to the build beside it.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { CATALOG_FILE } from '../src/diagnostics/catalog.js';

const LOG_LEVELS = new Set(['warn', 'error', 'fatal']);
/** One word alone could be something a person wrote. */
const CODE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/u;
const RUNNER_TOOLS = path.join('container', 'agent-runner', 'src', 'mcp-tools');

async function sources(directory: string): Promise<ts.SourceFile[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !/\.(?:test|d)\.ts$/u.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
  return Promise.all(
    files.map(async (file) => ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.ES2022)),
  );
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** The fixed texts an expression can be. One that holds a value from elsewhere gives none. */
function fixedTexts(node: ts.Expression): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return fixedTexts(node.expression);
  if (ts.isConditionalExpression(node)) return [...fixedTexts(node.whenTrue), ...fixedTexts(node.whenFalse)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const right = fixedTexts(node.right);
    return fixedTexts(node.left).flatMap((left) => right.map((end) => left + end));
  }
  return [];
}

/** A call whose first argument is a text the log will hold. */
function isLogCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isIdentifier(node.expression)) return node.expression.text === 'retriedWork';
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  const { expression: target, name } = node.expression;
  if (!LOG_LEVELS.has(name.text)) return false;
  return ts.isIdentifier(target)
    ? target.text === 'log'
    : ts.isPropertyAccessExpression(target) && target.name.text === 'log';
}

function errorClasses(parents: ReadonlyMap<string, string>): string[] {
  const isError = (name: string, seen = new Set<string>()): boolean => {
    const parent = parents.get(name);
    if (parent === undefined || seen.has(name)) return false;
    return parent.endsWith('Error') || isError(parent, seen.add(name));
  };
  return [...parents.keys()].filter((name) => isError(name));
}

function toolName(node: ts.Node): string | undefined {
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  const property = (key: string): ts.Expression | undefined =>
    node.properties
      .filter(ts.isPropertyAssignment)
      .find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === key)?.initializer;
  const name = property('name');
  return name && ts.isStringLiteral(name) && property('description') ? name.text : undefined;
}

export async function buildCatalog(root: string): Promise<Record<string, string[]>> {
  const texts = new Set<string>();
  const codes = new Set<string>();
  const parents = new Map<string, string>();
  const tools = new Set<string>();
  for (const source of await sources(path.join(root, 'src'))) {
    walk(source, (node) => {
      if (isLogCall(node) && node.arguments[0]) fixedTexts(node.arguments[0]).forEach((text) => texts.add(text));
      if (ts.isStringLiteralLike(node) && CODE.test(node.text)) codes.add(node.text);
      if (ts.isClassDeclaration(node) && node.name) {
        const base = node.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
        if (base && ts.isIdentifier(base.expression)) parents.set(node.name.text, base.expression.text);
      }
    });
  }
  for (const source of await sources(path.join(root, RUNNER_TOOLS))) {
    walk(source, (node) => {
      const name = toolName(node);
      if (name) tools.add(name);
    });
  }
  return {
    texts: [...texts].sort(),
    codes: [...codes].sort(),
    errorClasses: errorClasses(parents).sort(),
    tools: [...tools].sort(),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const file = path.join(root, CATALOG_FILE);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(await buildCatalog(root))}\n`);
}
