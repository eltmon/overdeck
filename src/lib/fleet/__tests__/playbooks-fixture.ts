/** A playbook with a design, a build and a check, and the agents for it (PAN-8214). */
import type { PolicyTarget } from '../policy-compile.js';

export const agent = (id: string, tags: string[], fields: Partial<PolicyTarget> = {}): PolicyTarget => ({ id, kind: 'a2a', name: id.split('/').at(-1)!, hostLabel: 'host', tags, takesWork: true, ...fields });

export const WORKER = agent('here/role:worker', ['code'], { kind: 'role', name: 'worker' });
export const DESIGNER = agent('a2a/design.example/ana', ['design']);
export const PHONE = agent('a2a/qa.example/phone', ['mobile-qa']);
export const AGENTS: readonly PolicyTarget[] = [WORKER, DESIGNER, PHONE];

export const FEATURE = `version: 1
id: mobile-feature
title: Build a screen for the phone app
match: [mobile feature]
inputs:
  ticket: { type: link, about: The ticket with the request. }
  environment: link
  secret_note: { type: text, optional: true }
steps:
  - id: design
    requires: [design]
    task: Design the screen.
    uses: [ticket]
    evidence:
      screens: link
  - id: build
    requires: [code]
    task: Build the screen.
    uses: [ticket, design.screens]
    evidence:
      pull_request: link
  - id: check
    requires: [mobile-qa]
    task: |
      Try the screen on a phone.
      Look at both sizes.
    uses: [environment, design.screens, build.pull_request]
    evidence:
      verdict: { type: choice, options: [pass, fail] }
      blockers: number
    success: [{ evidence: verdict, is: pass }]
    stop: [{ evidence: blockers, at_least: 3, say: Too much is broken. }]
    escalate: [{ evidence: blockers, at_least: 1, say: Ship with a known fault? }]
output:
  title: A tested screen
  evidence: [build.pull_request, check.verdict]
`;
