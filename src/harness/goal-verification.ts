import { isAbsolute, relative, resolve, sep } from 'path';
import type { TaskContract } from './types';
import {
  equalRequestedChecks,
  locateRequestedChecks,
  requestedLocalChecks,
  type RequestedCheck,
} from './verification';

export type GoalVerificationCorrection =
  | { readonly previous: RequestedCheck; readonly next: RequestedCheck }
  | { readonly blocker: string };

const clarification =
  'The Goal check could not be identified. Specify “Replace `old command` with `new command`”, with each workspace directory if needed.';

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
