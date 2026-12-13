#!/usr/bin/env node
'use strict';

/**
 * Static Angular change-detection risk scanner.
 * Requires the "typescript" package in the target workspace.
 * This tool reports review candidates; it does not prove runtime rendering failures.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'reports', 'angular-change-detection-audit.json');
const SKIP = new Set(['node_modules', 'dist', 'coverage', '.angular', '.git', 'vendor', 'build']);
const TS_EXT = new Set(['.ts', '.tsx']);
const findings = [];
const components = [];
let ts;

function addFinding(file, node, severity, category, message, recommendation) {
  const pos = node && typeof node.getStart === 'function' ? node.getStart() : 0;
  const lc = node && typeof node.getSourceFile === 'function'
    ? node.getSourceFile().getLineAndCharacterOfPosition(pos)
    : { line: 0, character: 0 };
  findings.push({
    file: path.relative(ROOT, file).replace(/\\/g, '/'),
    line: lc.line + 1,
    column: lc.character + 1,
    severity, category, message, recommendation
  });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function walk(dir, files = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.storybook') continue;
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) walk(path.join(dir, entry.name), files);
    } else if (TS_EXT.has(path.extname(entry.name)) && !entry.name.endsWith('.d.ts')) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function decoratorName(decorator) {
  const expr = decorator.expression;
  return ts.isCallExpression(expr) ? expr.expression.getText() : expr.getText();
}

function hasComponentDecorator(node) {
  const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) || [] : [];
  return decorators.find(d => decoratorName(d).split('.').pop() === 'Component');
}

function propertyValue(obj, key) {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
  const prop = obj.properties.find(p =>
    (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
    p.name && (p.name.getText().replace(/['"]/g, '') === key)
  );
  return prop && ts.isPropertyAssignment(prop) ? prop.initializer : null;
}

function isCallNamed(node, name) {
  return ts.isCallExpression(node) &&
    (ts.isIdentifier(node.expression) ? node.expression.text :
      ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '') === name;
}

function analyzeFile(file) {
  const sourceText = fs.readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const componentClasses = new Set();

  function visit(node) {
    if (ts.isClassDeclaration(node) && node.name) {
      const decorator = hasComponentDecorator(node);
      if (decorator) {
        const arg = ts.isCallExpression(decorator.expression) ? decorator.expression.arguments[0] : null;
        const cd = propertyValue(arg, 'changeDetection');
        const onPush = Boolean(cd && /OnPush/.test(cd.getText()));
        const record = { name: node.name.text, file: path.relative(ROOT, file).replace(/\\/g, '/'), changeDetection: onPush ? 'OnPush' : 'Default-or-unspecified' };
        components.push(record);
        componentClasses.add(node.name.text);
        if (!onPush) addFinding(file, decorator, 'info', 'default-change-detection',
          'Component uses Default or unspecified change detection.',
          'Consider OnPush where inputs are immutable and updates use signals, async pipe, or explicit change detection.');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);

  function inspect(node) {
    if (ts.isCallExpression(node)) {
      const text = node.expression.getText(source);
      if (text.endsWith('.detach') || text === 'detach') {
        addFinding(file, node, 'high', 'detached-change-detector',
          'ChangeDetectorRef.detach() can prevent normal change-detection checks.',
          'Verify every update path calls detectChanges(), or reattach the view when appropriate.');
      }
      if (text.endsWith('.detectChanges')) {
        addFinding(file, node, 'info', 'manual-detect-changes',
          'Manual detectChanges() call found.',
          'Confirm it is required; prefer signals, async pipe, or markForCheck() where possible.');
      }
      if (text.endsWith('.markForCheck')) {
        addFinding(file, node, 'info', 'manual-mark-for-check',
          'Explicit markForCheck() call found.',
          'Check whether the update can be expressed through signals or an async pipe.');
      }
      if (isCallNamed(node, 'subscribe')) {
        addFinding(file, node, 'medium', 'subscription',
          'RxJS subscribe() found; unmanaged subscriptions can leak or update views unexpectedly.',
          'Prefer async pipe or takeUntilDestroyed() and verify callbacks update state in an Angular-aware way.');
      }
      if (text.includes('runOutsideAngular')) {
        addFinding(file, node, 'medium', 'outside-angular-zone',
          'NgZone.runOutsideAngular() found; UI updates made outside Angular may not trigger checks in zone-based apps.',
          'Re-enter with NgZone.run(), or use signals / the configured zoneless notification APIs.');
      }
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (['push', 'pop', 'splice', 'sort', 'reverse', 'shift', 'unshift'].includes(method)) {
        addFinding(file, node, 'medium', 'in-place-array-mutation',
          'In-place array mutation detected; immutable input references may not change.',
          'For OnPush components, assign a new array reference or update the state through a signal.');
      }
    }

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left.getText(source);
      if (/\.[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/.test(left)) {
        addFinding(file, node, 'low', 'nested-object-mutation',
          'Nested object property assignment detected.',
          'If this object is an OnPush input, consider immutable updates that create new references at each changed level.');
      }
    }

    ts.forEachChild(node, inspect);
  }
  inspect(source);
}

function main() {
  const roots = ['src', 'projects'].filter(p => fs.existsSync(path.join(ROOT, p)));
  if (!roots.length) roots.push('.');
  const files = [...new Set(roots.flatMap(r => walk(path.join(ROOT, r))))];
  const pkg = readJson(path.join(ROOT, 'package.json')) || {};
  const angularPkg = readJson(path.join(ROOT, 'node_modules', '@angular', 'core', 'package.json'));
  const angularVersion = angularPkg && angularPkg.version || (pkg.dependencies && pkg.dependencies['@angular/core']) || null;

  try { ts = require(require.resolve('typescript', { paths: [ROOT] })); }
  catch {
    console.error('ERROR: TypeScript is not installed in this workspace. Run: npm install --save-dev typescript');
    process.exitCode = 2;
    return;
  }

  for (const file of files) {
    try { analyzeFile(file); }
    catch (error) {
      findings.push({ file: path.relative(ROOT, file).replace(/\\/g, '/'), line: 1, column: 1,
        severity: 'low', category: 'analysis-error', message: error.message,
        recommendation: 'Review this file manually; the scanner could not analyze it.' });
    }
  }

  const configFiles = [];
  for (const name of ['src/app/app.config.ts', 'src/app/app.module.ts', 'src/main.ts', 'src/main.server.ts']) {
    const full = path.join(ROOT, name);
    if (fs.existsSync(full)) configFiles.push({ name, text: fs.readFileSync(full, 'utf8') });
  }
  const zoneless = configFiles.some(x => /provideZonelessChangeDetection|provideExperimentalZonelessChangeDetection/.test(x.text));
  const report = {
    generatedAt: new Date().toISOString(),
    workspace: path.basename(ROOT),
    angularVersion,
    typescriptVersion: ts.version,
    scannedFiles: files.length,
    componentsDetected: components.length,
    changeDetection: {
      onPushComponents: components.filter(c => c.changeDetection === 'OnPush').length,
      defaultOrUnspecifiedComponents: components.filter(c => c.changeDetection !== 'OnPush').length,
      zonelessProviderDetected: zoneless
    },
    summary: {
      high: findings.filter(f => f.severity === 'high').length,
      medium: findings.filter(f => f.severity === 'medium').length,
      low: findings.filter(f => f.severity === 'low').length,
      info: findings.filter(f => f.severity === 'info').length
    },
    components,
    findings: findings.sort((a, b) => ({ high: 0, medium: 1, low: 2, info: 3 }[a.severity] - ({ high: 0, medium: 1, low: 2, info: 3 }[b.severity]) || a.file.localeCompare(b.file) || a.line - b.line)),
    limitations: [
      'Static analysis only; it cannot prove the runtime cause of a view that fails to render.',
      'Heuristic mutation and subscription findings require manual review.',
      'Template bindings, third-party components, and all custom scheduling behavior are not fully modeled.'
    ]
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n');
  console.log('Angular Change Detection Audit');
  console.log('------------------------------');
  console.log('Angular:', angularVersion || 'not detected');
  console.log('Files scanned:', files.length);
  console.log('Components:', components.length);
  console.log('Findings:', report.summary);
  console.log('Report:', path.relative(ROOT, OUT));
}

main();
