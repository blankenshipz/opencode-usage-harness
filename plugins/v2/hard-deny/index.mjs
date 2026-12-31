// Hard-deny classifier, layer L6: the decision adapter used by full-auto.mjs.

import os from 'node:os';
import { classify } from './classify.mjs';

/**
 * Classify a shell command for a project ({ roots }) in `cwd` (undefined: unknown directory).
 * opts: home, tmpdir, amendOk, disk, gitAlias, publish, limits.
 * Returns { decision: 'ALLOW'|'DENY'|'ASK', rule, reason, findings }; never throws.
 */
export function classifyCommand(command, cwd, project, opts = {}) {
  const { home = process.env.HOME || os.homedir(), ...rest } = opts;
  return classify(command, { ...rest, home, cwd, roots: project?.roots ?? [] });
}

/**
 * null when the command is allowed, else one entry { rule, reason, detail, outcome, entries }.
 * outcome DENY keeps the rule of the violation; outcome ASK always has rule 'opaque', which
 * hardDenyMessage() turns into the rewrite request instead of the hard-deny text. `entries` lists
 * every finding of that outcome in the same { rule, reason, ... } shape.
 *
 * paths: false (re-check of one parsed resource without a directory; the whole command was already
 * classified): only proven history and secret violations count.
 */
export function hardDenyCheckV2(command, cwd, project, opts = {}) {
  const { paths = true, ...rest } = opts;
  const result = classifyCommand(command, paths ? cwd : undefined, project, rest);
  let { decision } = result;
  let found = result.findings.filter(finding => finding.decision === decision);
  if (!paths) {
    found = result.findings.filter(finding => finding.decision === 'DENY' && finding.rule !== 'delete');
    decision = found.length ? 'DENY' : 'ALLOW';
  }
  if (decision === 'ALLOW') return null;
  const entries = found.map(({ rule, reason, detail }) => ({ rule, reason, detail: detail ?? null, outcome: decision }));
  return { ...entries[0], entries };
}
