#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ROOT = process.cwd();
const SKIP = new Set(['node_modules','dist','coverage','.angular','.git','vendor','build']);
let ts;
const components = [];
const findings = [];

function walk(dir, out) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.storybook') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(full, out); }
    else if (/\.component\.ts$|\.page\.ts$/.test(e.name)) out.push(full);
  }
  return out;
}
function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/'); }
function validators(text) {
  const rules = [
    ['required', /Validators\.required\b|\brequired\b/i, 'This field is required.'],
    ['requiredTrue', /Validators\.requiredTrue\b/, 'Please accept this field.'],
    ['email', /Validators\.email\b|type\s*=\s*["']email["']|\bemail\s*:/i, 'Enter a valid email address.'],
    ['minLength', /Validators\.minLength\s*\(\s*(\d+)/, 'Value is shorter than the minimum length.'],
    ['maxLength', /Validators\.maxLength\s*\(\s*(\d+)/, 'Value exceeds the maximum length.'],
    ['min', /Validators\.min\s*\(\s*([^)]+)/, 'Value is below the minimum allowed.'],
    ['max', /Validators\.max\s*\(\s*([^)]+)/, 'Value is above the maximum allowed.'],
    ['pattern', /Validators\.pattern\s*\(\s*(['"][^'"]+['"])/, 'Value does not match the required format.']
  ];
  const out = [];
  for (const item of rules) {
    const m = text.match(item[1]);
    if (m) out.push({ rule: item[0], argument: m[1] || null, suggestedMessage: item[2] });
  }
  if (/Validators\.(?!required\b|requiredTrue\b|email\b|minLength\b|maxLength\b|min\b|max\b|pattern\b)[A-Za-z_$]\w*|\b[A-Z]\w*Validator\b/.test(text)) {
    out.push({ rule: 'custom', argument: null, suggestedMessage: null });
  }
  return out;
}
function messagesFor(template, field) {
  const lines = template.split(/\r?\n/);
  const found = [];
  let inField = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.indexOf('formControlName="' + field + '"') >= 0 ||
        line.indexOf("formControlName='" + field + "'") >= 0 ||
        line.indexOf('name="' + field + '"') >= 0 ||
        line.indexOf("name='" + field + "'") >= 0) inField = true;
    if (inField && /(required|invalid|must be|minimum|maximum|enter a valid|valid email|password|PAN|error)/i.test(line) &&
        /(\*ngIf|@if|hasError|errors?\[|mat-error|<small|<span|<p|<div)/i.test(line)) {
      const text = line.replace(/<[^>]*>/g, ' ').replace(/\{\{.*?\}\}/g, ' ').replace(/\s+/g, ' ').trim();
      if (text) found.push({ line: i + 1, text });
    }
    if (inField && /<\/(div|label|mat-form-field|fieldset)>/i.test(line)) inField = false;
  }
  return found;
}
function analyze(file) {
  const source = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let name = path.basename(file, '.component.ts');
  let template = '';
  let templatePath = null;
  function visit(node) {
    if (ts.isClassDeclaration(node) && node.name) {
      const decs = ts.canHaveDecorators(node) ? ts.getDecorators(node) || [] : [];
      const dec = decs.find(d => {
        const e = d.expression;
        return (ts.isCallExpression(e) ? e.expression.getText() : e.getText()).split('.').pop() === 'Component';
      });
      if (dec) {
        name = node.name.text;
        const arg = ts.isCallExpression(dec.expression) ? dec.expression.arguments[0] : null;
        if (arg && ts.isObjectLiteralExpression(arg)) for (const p of arg.properties) {
          if (!p.name) continue;
          const key = p.name.getText().replace(/['"]/g, '');
          if (key === 'templateUrl' && ts.isStringLiteralLike(p.initializer)) {
            templatePath = path.resolve(path.dirname(file), p.initializer.text);
            if (fs.existsSync(templatePath)) template = fs.readFileSync(templatePath, 'utf8');
          }
          if (key === 'template' && (ts.isStringLiteralLike(p.initializer) || ts.isNoSubstitutionTemplateLiteral(p.initializer))) template = p.initializer.text;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  if (!/Component/.test(source)) return;

  const fields = new Map();
  const rx = /(['"]?)([A-Za-z_$][\w$-]*)\1\s*:\s*\[([\s\S]*?)\]/g;
  let m;
  while ((m = rx.exec(source))) fields.set(m[2], { validators: validators(m[3]), source: 'reactive-form' });
  const rxControl = /(['"]?)([A-Za-z_$][\w$-]*)\1\s*:\s*(?:new\s+)?FormControl(?:<[^>]+>)?\s*\(([\s\S]*?)\)/g;
  while ((m = rxControl.exec(source))) fields.set(m[2], { validators: validators(m[3]), source: 'FormControl' });

  for (const line of template.split(/\r?\n/)) {
    const f = line.match(/(?:formControlName|name)\s*=\s*["']([^"']+)["']/);
    if (!f) continue;
    const field = f[1];
    const existing = fields.get(field) || { validators: [], source: 'template' };
    const htmlRules = [
      ['required', /\brequired\b/, 'This field is required.'],
      ['email', /\btype\s*=\s*["']email["']/, 'Enter a valid email address.'],
      ['minLength', /\bminlength\s*=\s*["'](\d+)["']/, 'Value is shorter than the minimum length.'],
      ['maxLength', /\bmaxlength\s*=\s*["'](\d+)["']/, 'Value exceeds the maximum length.'],
      ['pattern', /\bpattern\s*=\s*["']([^"']+)["']/, 'Value does not match the required format.']
    ];
    for (const r of htmlRules) {
      const hit = line.match(r[1]);
      if (hit && !existing.validators.some(v => v.rule === r[0])) existing.validators.push({ rule: r[0], argument: hit[1] || null, suggestedMessage: r[2] });
    }
    fields.set(field, existing);
  }

  const component = { component: name, componentFile: rel(file),
    templateFile: templatePath && fs.existsSync(templatePath) ? rel(templatePath) : (template ? '[inline template]' : null), fields: [] };
  for (const [fieldName, data] of fields) {
    const tag = (template.match(new RegExp('<input[^>]*(formControlName|name)=["\\x27]' + fieldName + '["\\x27][^>]*>', 'i')) || [''])[0];
    const inputType = (tag.match(/\btype\s*=\s*["']([^"']+)["']/i) || [])[1] || null;
    const hints = [];
    if (inputType === 'email' || /email/i.test(fieldName)) hints.push('email');
    if (/password|passcode/i.test(fieldName)) hints.push('password');
    if (/pan/i.test(fieldName)) hints.push('PAN');
    if (/mobile|phone|contact/i.test(fieldName)) hints.push('mobile');
    const messages = messagesFor(template, fieldName);
    const required = data.validators.some(v => v.rule === 'required' || v.rule === 'requiredTrue');
    component.fields.push({ field: fieldName, inputType, inferredFieldType: hints, required,
      validators: data.validators, messages,
      messageStatus: messages.length ? 'message-found-heuristic' : (data.validators.length ? 'message-not-found' : 'no-validator-detected') });
    if (data.validators.length && !messages.length) findings.push({ severity: 'warning',
      category: 'missing-validation-message', component: name, componentFile: rel(file),
      templateFile: component.templateFile, field: fieldName, rules: data.validators.map(v => v.rule),
      message: 'Validator detected but matching user-facing message was not confidently found.' });
    if (/pan/i.test(fieldName) && data.validators.some(v => v.rule === 'pattern')) findings.push({
      severity: 'info', category: 'pan-pattern-review', component: name, componentFile: rel(file),
      field: fieldName, message: 'Review PAN pattern. Common structure: five letters, four digits, one letter. This does not verify authenticity.' });
  }
  components.push(component);
}
function main() {
  try { ts = require(require.resolve('typescript', { paths: [process.cwd()] })); }
  catch (_) { console.error('TypeScript required. Run npm install --save-dev typescript'); process.exitCode = 2; return; }
  const roots = ['src', 'projects'].filter(x => fs.existsSync(path.join(ROOT, x)));
  const files = (roots.length ? roots : ['.']).flatMap(x => walk(path.join(ROOT, x)));
  for (const f of files) try { analyze(f); } catch (e) {
    findings.push({ severity: 'info', category: 'analysis-error', componentFile: rel(f), message: e.message });
  }
  const summary = {
    componentsScanned: components.length,
    fieldsDetected: components.reduce((n, c) => n + c.fields.length, 0),
    requiredFields: components.reduce((n, c) => n + c.fields.filter(f => f.required).length, 0),
    validatorsDetected: components.reduce((n, c) => n + c.fields.reduce((a, f) => a + f.validators.length, 0), 0),
    missingMessages: findings.filter(f => f.category === 'missing-validation-message').length
  };
  const report = { generatedAt: new Date().toISOString(), workspace: path.basename(ROOT),
    typescriptVersion: ts.version, summary, components, findings,
    limitations: ['Static heuristic analysis; does not execute Angular forms.',
      'Message matching may miss shared components, translation pipes, complex nested templates and dynamic forms.',
      'Custom validator internals are not executed.',
      'PAN format checks do not verify authenticity or ownership.'] };
  const dir = path.join(ROOT, 'reports');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'angular-form-validation-audit.json'), JSON.stringify(report, null, 2) + '\n');
  const rows = [];
  for (const c of components) for (const f of c.fields) rows.push('| ' + c.component + ' | ' + c.componentFile + ' | ' +
    (c.templateFile || '-') + ' | ' + f.field + ' | ' + (f.required ? 'Yes' : 'No') + ' | ' +
    f.validators.map(v => v.rule).join(', ') + ' | ' + (f.messages.map(x => x.text).join(' / ') || 'Not detected') + ' |');
  const md = ['# Angular Form Validation Audit', '', 'Generated: ' + report.generatedAt, '',
    '## Summary', '', ...Object.entries(summary).map(x => '- **' + x[0] + ':** ' + x[1]), '',
    '## Fields and messages', '', '| Component | Component file | Template | Field | Required | Validators | Detected message |',
    '|---|---|---|---|---|---|---|', ...(rows.length ? rows : ['| No form fields detected | - | - | - | - | - | - |']), '',
    '## Findings', '', ...(findings.length ? findings.map(x => '- **' + x.severity + ' / ' + x.category + '** ' + (x.component || '') + ' ' + (x.field || '') + ': ' + x.message) : ['No findings generated.']), '',
    '## Limitations', '', ...report.limitations.map(x => '- ' + x), ''].join('\n');
  fs.writeFileSync(path.join(dir, 'angular-form-validation-audit.md'), md);
  console.log('Audit complete:', JSON.stringify(summary, null, 2));
  console.log('Reports: reports/angular-form-validation-audit.json and reports/angular-form-validation-audit.md');
}
main();
