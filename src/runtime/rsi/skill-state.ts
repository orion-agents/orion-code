import { lstatSync } from 'fs';
import { join } from 'path';
import { createProductionFilesystemSkillProviderV1 } from '../skills/filesystem-skill-provider';
import { readIfPresent } from './receipt';
import type { RsiSkillCandidate } from './proposal';

export function readWorktreeSkill(root: string, path: string): string | undefined {
  const parts = path.split('/');
  for (let length = 1; length < parts.length; length++) {
    const current = join(root, ...parts.slice(0, length));
    try {
      if (!lstatSync(current).isDirectory())
        throw new Error(`Non-directory Skill parent ${current}.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  return readIfPresent(join(root, path));
}

export async function inspectRsiSkill(
  root: string,
  candidate: Pick<RsiSkillCandidate, 'path' | 'skill'>,
  expected: string | undefined,
  configuredPaths?: string[]
) {
  const other = candidate.path.startsWith('.agents/')
    ? `.orion-code/skills/${candidate.skill}/SKILL.md`
    : `.agents/skills/${candidate.skill}/SKILL.md`;
  if (
    readWorktreeSkill(root, candidate.path) !== expected ||
    readWorktreeSkill(root, other) !== undefined
  ) {
    throw new Error(
      'RSI Skill content differs from the expected revision or has another project copy.'
    );
  }
  const provider = createProductionFilesystemSkillProviderV1({
    cwd: root,
    watch: false,
    configuredPaths,
  });
  const signal = new AbortController().signal;
  const scope = { id: 'rsi-verification' };
  const catalog = await provider.list(scope, signal);
  const found = catalog.descriptors.filter(item => item.name === candidate.skill);
  const expectedCount = expected === undefined ? 0 : 1;
  if (
    !catalog.complete ||
    found.length !== expectedCount ||
    (found[0] && found[0].sourceScope !== 'project')
  ) {
    throw new Error('RSI could not resolve exactly the expected Skill in the production catalog.');
  }
  return { name: candidate.skill, descriptor: found[0] };
}
