# Angular Change Detection Audit

A small Node.js CLI that statically scans an Angular workspace for common change-detection risk patterns and produces a JSON report.

## What it checks

- Components using Default or unspecified change detection versus \`ChangeDetectionStrategy.OnPush\`
- \`ChangeDetectorRef.detach()\`, \`detectChanges()\`, and \`markForCheck()\`
- RxJS \`subscribe()\` calls that may need lifecycle management
- \`NgZone.runOutsideAngular()\` call sites
- Common in-place array mutations such as \`push()\`, \`splice()\`, and \`sort()\`
- Nested object property assignments
- Angular version and common zoneless provider configuration

## Requirements

- Node.js 18 or newer
- An Angular workspace
- TypeScript installed in that workspace

## Install

From the root of your Angular application:

\`\`\`bash
npm install --save-dev typescript
\`\`\`

Copy \`tools/angular-change-detection-audit.cjs\` into the workspace, then add this script to the root \`package.json\`:

\`\`\`json
{
  "scripts": {
    "audit:change-detection": "node tools/angular-change-detection-audit.cjs"
  }
}
\`\`\`

Run:

\`\`\`bash
npm run audit:change-detection
\`\`\`

The report is written to:

\`\`\`text
reports/angular-change-detection-audit.json
\`\`\`

## Running from this repository

Install TypeScript and run the CLI:

\`\`\`bash
npm install
npm run audit
\`\`\`

## Severity guide

| Severity | Meaning |
| --- | --- |
| High | A pattern that can directly suppress normal view checks, such as detaching a change detector |
| Medium | A pattern that commonly causes stale UI, lifecycle, or zone-related issues |
| Low | A heuristic that deserves review in context |
| Info | An observation or manual change-detection API usage |

## Important limitations

This is a **static heuristic scanner**, not a runtime debugger. It cannot guarantee that a particular component will or will not render. A finding is a review lead, not proof of a defect. It does not fully model Angular templates, custom schedulers, third-party libraries, or every signal/RxJS interaction.

For a real rendering issue, reproduce it and inspect the component inputs, template bindings, browser console, network responses, async data flow, and Angular DevTools component state alongside this report.

## Suggested workflow

1. Run the audit on the affected Angular workspace.
2. Sort findings by severity and inspect the exact source lines.
3. Confirm whether the component uses OnPush, signals, observables, or zoneless change detection.
4. Fix the root cause rather than adding \`detectChanges()\` everywhere.
5. Re-run unit tests and the audit.

## License

MIT
