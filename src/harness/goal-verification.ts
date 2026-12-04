import { isAbsolute, relative, resolve, sep } from 'path';
import type { TaskContract } from './types';
import {
  criterionHasAuthorizedWaiver,
  equalRequestedChecks,
  locateRequestedChecks,
  requestedLocalChecks,
  requiredVerificationKinds,
  type RequestedCheck,
} from './verification';

export type GoalVerificationCorrection =
  | { readonly previous: RequestedCheck; readonly next: RequestedCheck }
  | { readonly blocker: string };

const clarification =
  'The Goal check could not be identified. Specify “Replace `old command` with `new command`”, with each workspace directory if needed.';

/** An explicit user correction can give one unresolved verification its missing selector. */
export function bindUnspecifiedVerification(
  contract: TaskContract,
  input: string
): TaskContract | undefined {
  const prose = input.replace(/\x60[^\x60]+\x60/gu, ' ').trim();
  const replacement =
    /^(?:please\s+)?(?:replace|change|switch)\s+(?:(?:the|previous|old|current|required|generic|unbound|unspecified|workflow)\s+)*(?:verification|check)\s+(?:with|to)\b/iu.test(
      prose
    ) ||
    /^(?:请\s*)?(?:(?:把|将)\s*)?(?:原来的?|之前的?|前面的?|当前的?|通用的?|未指定的?|工作流的?)*(?:验证|检查)\s*(?:改为|改成|换成|换为|替换为|指定为|绑定到)/u.test(
      prose
    );
  if (!replacement) return undefined;

  const checks = locateRequestedChecks(input);
  if (checks.length !== 1) return undefined;
  const [check] = checks;
  const workspace = contract.allowedScope.cwd;
  const scoped = relative(workspace, resolve(workspace, check.cwd ?? '.'));
  if (scoped === '..' || isAbsolute(scoped) || scoped.startsWith(`..${sep}`)) return undefined;

  const verification = (contract.criteria ?? []).filter(
    criterion =>
      requiredVerificationKinds(criterion.statement).length > 0 &&
      !criterionHasAuthorizedWaiver(criterion)
  );
  if (verification.length !== 1 && !/\b(?:generic|unbound|unspecified)\b|通用|未指定/iu.test(prose))
    return undefined;
  const unbound = verification.filter(criterion => {
    const kinds = requiredVerificationKinds(criterion.statement);
    return (
      kinds.length === 1 &&
      kinds[0] === 'generic' &&
      !requestedLocalChecks(criterion.statement).length
    );
  });
  if (unbound.length !== 1) return undefined;

  const [criterion] = unbound;
  const line = input
    .slice(input.lastIndexOf('\n', check.start) + 1)
    .split('\n', 1)[0]
    .trim();
  const statement = requiredVerificationKinds(line).includes(check.kind)
    ? line
    : `Run \`${check.command}\` in \`${check.cwd ?? '.'}\` to verify the workflow.`;
  const replace = (previous: string) => (previous === criterion.statement ? statement : previous);
  return {
    ...contract,
    requirements: contract.requirements.map(replace),
    successCriteria: contract.successCriteria.map(replace),
    criteria: contract.criteria?.map(item =>
      item.id === criterion.id ? { ...item, statement, evidenceRefs: [], status: 'pending' } : item
    ),
  };
}

/** Only explicit user correction can supersede a required verification selector. */
export function goalVerificationCorrection(
  contract: TaskContract,
  input: string
): GoalVerificationCorrection | undefined {
  const prose = input.replace(/\x60[^\x60]+\x60/gu, ' ');
  const nextFirst = /\b(?:instead of|rather than)\b|而不是|取代|代替/u.test(prose.toLowerCase());
  const oldFirst = /\b(?:replace|supersede|switch from|change from)\b|替换|改为|换成/u.test(
    prose.toLowerCase()
  );
  if (!nextFirst && !oldFirst) return undefined;
  const requested = locateRequestedChecks(input);
  const refersToCheck =
    /\b(?:replace|supersede|change|switch)\s+(?:(?:the|earlier|previous|old|existing|required|original|goal)\s+)*(?:check|verification|test)\b/iu.test(
      prose
    ) ||
    /\b(?:instead of|rather than)\s+(?:(?:the|earlier|previous|old|existing|required|original|goal)\s+)*(?:check|verification|test)\b/iu.test(
      prose
    ) ||
    /(?:替换|更改|修改).{0,10}(?:验证|检查|测试)|(?:验证|检查|测试).{0,10}(?:改为|换成|替换)|(?:取代|代替|而不是).{0,10}(?:验证|检查|测试)/u.test(
      prose
    );
  const [first, second] = requested;
  const between = second
    ? input.slice(first.end, second.start).replace(/\x60[^\x60]+\x60/gu, ' ')
    : '';
  const replacementFirst =
    /\b(?:instead of|rather than|to replace|to supersede)\b|而不是|取代|代替|替换(?![成为])/iu.test(
      between
    );
  const originalFirst = oldFirst && /\b(?:with|to)\b|改为|换成|替换[成为]/iu.test(between);
  if (!(refersToCheck || replacementFirst || originalFirst)) return undefined;
  if (!first || requested.length > 2 || (second && !replacementFirst && !originalFirst)) {
    return { blocker: clarification };
  }
  const workspace = contract.allowedScope.cwd;
  const existing: RequestedCheck[] = [];
  for (const criterion of contract.criteria ?? []) {
    for (const check of requestedLocalChecks(criterion.statement)) {
      if (!existing.some(prior => equalRequestedChecks(prior, check, workspace)))
        existing.push(check);
    }
  }
  const wanted = !second || replacementFirst ? first : second;
  const oldSelector = !second ? undefined : replacementFirst ? second : first;
  const matching = existing.filter(check =>
    oldSelector
      ? check.command === oldSelector.command &&
        (oldSelector.cwd === undefined || equalRequestedChecks(check, oldSelector, workspace))
      : check.kind === wanted.kind
  );
  if (
    !matching.length &&
    oldSelector &&
    existing.some(check => equalRequestedChecks(check, wanted, workspace))
  )
    return undefined;
  if (matching.length !== 1) return { blocker: clarification };
  const [previous] = matching;
  const next = { kind: wanted.kind, command: wanted.command, cwd: wanted.cwd ?? previous.cwd };
  const scoped = relative(workspace, resolve(workspace, next.cwd ?? '.'));
  if (scoped === '..' || isAbsolute(scoped) || scoped.startsWith(`..${sep}`)) {
    return { blocker: 'Choose a replacement check inside this Goal’s workspace.' };
  }
  if (previous.kind !== next.kind) {
    return {
      blocker:
        'Replace the Goal check with a direct check of the same kind. For a different verification requirement, specify the corrected Goal objective.',
    };
  }
  return { previous, next };
}
