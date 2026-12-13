# Angular Form Validation Audit

Static audit utility for Angular reactive and template-driven forms.

## Detects

- Validators: required, requiredTrue, email, minLength, maxLength, min, max, pattern and recognizable custom validators.
- Template attributes: required, type=email, minlength, maxlength and pattern.
- Component class, TypeScript file, linked HTML template and form field name.
- Required status, detected validation rules, likely error message text and fields with missing messages.
- Field hints inferred from names: email, password, PAN and mobile.

## Run inside an Angular workspace

Install TypeScript if it is not already available:

```bash
npm install --save-dev typescript
```

Copy `tools/angular-form-validation-audit.cjs` into the Angular workspace and run:

```bash
node tools/angular-form-validation-audit.cjs
```

Optional package.json script:

```json
{
  "scripts": {
    "audit:forms": "node tools/angular-form-validation-audit.cjs"
  }
}
```

## Reports

- `reports/angular-form-validation-audit.json`
- `reports/angular-form-validation-audit.md`

## Accuracy and limitations

This is static heuristic analysis, not runtime form testing. Message matching may miss shared error components, translation pipes, deeply nested templates and dynamically generated forms. Custom validator implementations are not executed. PAN pattern checks can review structural format only; they cannot verify PAN authenticity or ownership. Review findings manually.
