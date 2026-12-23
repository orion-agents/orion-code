import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import filesystemIo from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
  createFilesystemSkillProviderV1,
  createFilesystemSkillRootsV1,
  createProductionFilesystemSkillProviderV1,
  FilesystemSkillProviderError,
  type FilesystemSkillWatchFactoryV1,
} from '../src/runtime/skills/filesystem-skill-provider';
import { LazySkillRuntime, StaleSkillCatalogError } from '../src/runtime/skills';

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'orion-filesystem-skills-'));
  temporaryRoots.push(root);
  return root;
}

function writeSkill(
  root: string,
  directory: string,
  input: {
    name: string;
    description: string;
    body?: string;
    tools?: readonly string[];
  }
): string {
  const skillDirectory = join(root, directory);
  mkdirSync(skillDirectory, { recursive: true });
  const tools = input.tools?.length
    ? `tools:\n${input.tools.map(tool => `  - ${tool}`).join('\n')}\n`
    : '';
  writeFileSync(
    join(skillDirectory, 'SKILL.md'),
    `---\nname: ${input.name}\ndescription: ${input.description}\n${tools}---\n\n${input.body ?? '# Selected body'}\n`,
    'utf8'
  );
  return skillDirectory;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('FilesystemSkillProviderV1', () => {
  test('keeps a healthy root available while another root is stalled and retries on the next scan', async () => {
    const root = temporaryRoot();
    const slow = join(root, 'aaa-slow');
    const healthy = join(root, 'zzz-healthy');
    writeSkill(slow, 'delayed', { name: 'delayed', description: 'Delayed sibling' });
    writeSkill(healthy, 'ready', { name: 'ready', description: 'Healthy sibling' });
    const actualRealpath = filesystemIo.realpath;
    let resolveLookup!: (path: string) => void;
    const pending = new Promise<string>(resolve => (resolveLookup = resolve));
    const realpath = jest
      .spyOn(filesystemIo, 'realpath')
      .mockImplementation(async (path, options) =>
        path === slow ? pending : actualRealpath(path, options)
      );
    const watched = new Set<string>();
    const provider = createFilesystemSkillProviderV1({
      roots: [slow, healthy].map(path => ({ path, sourceScope: 'project' as const })),
      rootScanTimeoutMs: 250,
      watchFactory: path => {
        watched.add(path);
        return { close: () => void watched.delete(path) };
      },
    });
    const subscription = provider.subscribe(() => undefined, new AbortController().signal);
    try {
      const scope = { id: 'slow-skill-root' };
      const first = await provider.list(scope, AbortSignal.timeout(1_200));
      expect(first.complete).toBe(false);
      expect(first.descriptors.map(skill => skill.name)).toEqual(['ready']);
      expect(watched).toContain(healthy);
      expect(watched).not.toContain(slow);
      expect(provider.stats()).toMatchObject({ rootScanTimeouts: 1, skillFilesObserved: 1 });

      realpath.mockRestore();
      resolveLookup(await actualRealpath(slow));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(provider.stats().skillFilesObserved).toBe(1);
      expect(watched).not.toContain(slow);

      const next = await provider.list(scope, AbortSignal.timeout(1_200));
      expect(next.complete).toBe(true);
      expect(next.descriptors.map(skill => skill.name)).toEqual(['delayed', 'ready']);
      expect(watched).toContain(slow);
    } finally {
      realpath.mockRestore();
      resolveLookup(slow);
      await subscription.dispose();
    }
  });

  test('cancels a root lookup promptly and preserves the previous catalog', async () => {
    const root = temporaryRoot();
    writeSkill(root, 'ready', { name: 'ready', description: 'Prior catalog' });
    const provider = createFilesystemSkillProviderV1({
      roots: [{ path: root, sourceScope: 'project' }],
      watch: false,
      rootScanTimeoutMs: 1_000,
    });
    const scope = { id: 'cancel-skill-discovery' };
    const previous = await provider.list(scope, new AbortController().signal);
    const actualRealpath = filesystemIo.realpath;
    let resolveLookup!: (path: string) => void;
    const pending = new Promise<string>(resolve => (resolveLookup = resolve));
    const realpath = jest.spyOn(filesystemIo, 'realpath').mockReturnValueOnce(pending);
    const controller = new AbortController();
    const reason = new Error('stopped by user');
    try {
      const scan = provider.list(scope, controller.signal);
      controller.abort(reason);
      await expect(scan).rejects.toBe(reason);
      expect(provider.stats().rootScanTimeouts).toBe(0);
      const skill = await provider.get(previous.descriptors[0].id, new AbortController().signal);
      expect(skill?.name).toBe('ready');
    } finally {
      realpath.mockRestore();
      resolveLookup(await actualRealpath(root));
    }
  });

  test('observes builtin, user, configured, and project descriptors without loading bodies', async () => {
    const root = temporaryRoot();
    const cwd = join(root, 'project');
    const configHome = join(root, 'config');
    const builtinRoot = join(root, 'builtin');
    const configuredRoot = join(root, 'configured');
    const largeBody = `# Not catalog content\n${'body-sentinel '.repeat(2_000)}`;
    writeSkill(builtinRoot, 'builtin-only', {
      name: 'builtin-only',
      description: 'builtin descriptor',
      body: largeBody,
    });
    writeSkill(join(configHome, 'skills'), 'user-only', {
      name: 'user-only',
      description: 'user descriptor',
      body: largeBody,
    });
    writeSkill(configuredRoot, 'configured-only', {
      name: 'configured-only',
      description: 'configured descriptor',
      body: largeBody,
      tools: ['grep', 'read_file'],
    });
    writeSkill(join(cwd, '.orion-code', 'skills'), 'project-only', {
      name: 'project-only',
      description: 'project descriptor',
      body: largeBody,
    });
    const roots = createFilesystemSkillRootsV1({
      cwd,
      configHome,
      builtinRoot,
      configuredPaths: [configuredRoot],
    });
    const provider = createProductionFilesystemSkillProviderV1({
      cwd,
      configHome,
      builtinRoot,
      configuredPaths: [configuredRoot],
      watch: false,
      maxFrontmatterBytes: 1_024,
    });
    const signal = new AbortController().signal;

    const first = await provider.list({ id: 'project-scope' }, signal);
    const second = await provider.list({ id: 'another-scope-id' }, signal);

    expect(roots.map(item => item.sourceScope)).toEqual([
      'builtin',
      'user',
      'configured',
      'project',
      'project',
    ]);
    expect(roots.map(item => item.path)).toEqual([
      builtinRoot,
      join(configHome, 'skills'),
      configuredRoot,
      join(cwd, '.orion-code', 'skills'),
      join(cwd, '.agents', 'skills'),
    ]);
    expect(first.complete).toBe(true);
    expect(first.descriptors.map(item => [item.name, item.sourceScope])).toEqual([
      ['builtin-only', 'builtin'],
      ['configured-only', 'configured'],
      ['project-only', 'project'],
      ['user-only', 'user'],
    ]);
    expect(first.descriptors.find(item => item.name === 'configured-only')).toMatchObject({
      requestedCapabilities: ['grep', 'read_file'],
    });
    expect(first.digest).toBe(second.digest);
    expect(JSON.stringify(first)).not.toContain(root);
    expect(provider.stats()).toMatchObject({
      catalogScans: 2,
      skillFilesObserved: 8,
      frontmatterPrefixReads: 8,
      definitionReads: 0,
      definitionBytes: 0,
      resourceReads: 0,
      resourceBytes: 0,
    });
    expect(provider.stats().frontmatterPrefixBytes).toBeLessThan(8 * 1_024);
  });

  test('observes project skills written under .agents/skills without loading bodies', async () => {
    const root = temporaryRoot();
    const cwd = join(root, 'project');
    const configHome = join(root, 'config');
    const builtinRoot = join(root, 'builtin');
    const largeBody = `# Not catalog content\n${'body-sentinel '.repeat(2_000)}`;
    writeSkill(join(cwd, '.agents', 'skills'), 'agent-dir-skill', {
      name: 'agent-dir-skill',
      description: 'discovered through the .agents project root',
      body: largeBody,
    });
    // Same name in both project roots must stay observable (the lazy runtime,
    // not the provider, settles which one wins) and must not destabilize the
    // catalog digest across scans.
    writeSkill(join(cwd, '.agents', 'skills'), 'shared-name', {
      name: 'shared-name',
      description: 'from .agents',
      body: largeBody,
    });
    writeSkill(join(cwd, '.orion-code', 'skills'), 'shared-name', {
      name: 'shared-name',
      description: 'from .orion-code',
      body: largeBody,
    });
    const provider = createProductionFilesystemSkillProviderV1({
      cwd,
      configHome,
      builtinRoot,
      watch: false,
      maxFrontmatterBytes: 1_024,
    });
    const signal = new AbortController().signal;

    const first = await provider.list({ id: 'project-scope' }, signal);
    const second = await provider.list({ id: 'project-scope' }, signal);

    expect(first.complete).toBe(true);
    expect(new Set(first.descriptors.map(item => item.name))).toEqual(
      new Set(['agent-dir-skill', 'shared-name'])
    );
    expect(first.descriptors.filter(item => item.name === 'shared-name')).toHaveLength(2);
    expect(first.descriptors.every(item => item.sourceScope === 'project')).toBe(true);
    expect(second.digest).toBe(first.digest);
    expect(provider.stats()).toMatchObject({ definitionReads: 0, definitionBytes: 0 });
  });

  test('loads the selected definition then enforces manifest and realpath resource containment', async () => {
    const root = temporaryRoot();
    const outside = join(root, 'outside-secret.md');
    const skillsRoot = join(root, 'skills');
    const skillDirectory = writeSkill(skillsRoot, 'safe-skill', {
      name: 'safe-skill',
      description: 'safe descriptor',
      body: '# Full selected instructions\nUse references only on demand.',
    });
    const guide = join(skillDirectory, 'references', 'guide.md');
    const binary = join(skillDirectory, 'assets', 'fixture.bin');
    mkdirSync(dirname(guide), { recursive: true });
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(guide, 'trusted guide', 'utf8');
    writeFileSync(binary, Buffer.from([0, 1, 2, 3]));
    writeFileSync(outside, 'outside secret', 'utf8');
    if (process.platform !== 'win32') {
      symlinkSync(outside, join(skillDirectory, 'escape.md'));
    }
    const provider = createFilesystemSkillProviderV1({
      roots: [{ path: skillsRoot, sourceScope: 'configured' }],
      watch: false,
    });
    const signal = new AbortController().signal;
    const observation = await provider.list({ id: 'resource-scope' }, signal);
    const descriptor = observation.descriptors[0];

    expect(provider.stats().definitionReads).toBe(0);
    const definition = await provider.get(descriptor.id, signal);

    expect(definition?.body).toContain('# Full selected instructions');
    expect(definition?.body).not.toContain('description: safe descriptor');
    expect(definition?.resourceManifest.map(item => item.path)).toEqual([
      'assets/fixture.bin',
      'references/guide.md',
    ]);
    const resource = await provider.getResource(descriptor.id, 'references/guide.md', signal);
    expect(resource).toMatchObject({ content: 'trusted guide', mediaType: 'text/markdown' });
    await expect(
      provider.getResource(descriptor.id, '../outside-secret.md', signal)
    ).rejects.toThrow(FilesystemSkillProviderError);

    if (process.platform !== 'win32') {
      unlinkSync(guide);
      symlinkSync(outside, guide);
      await expect(
        provider.getResource(descriptor.id, 'references/guide.md', signal)
      ).rejects.toThrow('escapes its trusted realpath roots');
    }
    expect(provider.stats()).toMatchObject({
      definitionReads: 1,
      resourceReads: 1,
      unsafeEntriesRejected: process.platform === 'win32' ? 0 : 1,
    });
  });

  test('keeps 100 unselected filesystem Skills descriptor-only', async () => {
    const root = temporaryRoot();
    for (let index = 1; index <= 100; index++) {
      writeSkill(root, `skill-${index}`, {
        name: `skill-${index}`,
        description: `descriptor ${index}`,
        body: `# Body ${index}\n${'must-not-load-at-cold-start '.repeat(1_000)}`,
      });
    }
    const provider = createFilesystemSkillProviderV1({
      roots: [{ path: root, sourceScope: 'configured' }],
      watch: false,
      maxFrontmatterBytes: 1_024,
    });

    const observation = await provider.list({ id: 'hundred-skills' }, new AbortController().signal);

    expect(observation.complete).toBe(true);
    expect(observation.descriptors).toHaveLength(100);
    expect(provider.stats()).toMatchObject({
      skillFilesObserved: 100,
      frontmatterPrefixReads: 100,
      definitionReads: 0,
      definitionBytes: 0,
      resourceReads: 0,
      resourceBytes: 0,
    });
    expect(provider.stats().frontmatterPrefixBytes).toBeLessThan(100 * 1_024);
  });

  test('ignores session writes beside a missing Skill root and observes that root when created', async () => {
    const root = temporaryRoot();
    const config = join(root, 'config');
    const missingSkills = join(config, 'skills');
    const project = join(root, 'project');
    mkdirSync(config);
    writeSkill(project, 'selected', { name: 'selected', description: 'selected descriptor' });
    const watches = new Map<string, (event: string, filename?: string) => void>();
    const provider = createFilesystemSkillProviderV1({
      roots: [
        { path: missingSkills, sourceScope: 'user' },
        { path: project, sourceScope: 'project' },
      ],
      watchDebounceMs: 0,
      watchFactory: (path, invalidate) => {
        watches.set(path, invalidate);
        return { close: () => void watches.delete(path) };
      },
    });
    const runtime = new LazySkillRuntime({ providers: [provider] });
    try {
      const catalog = await runtime.observe({ id: 'missing-user-skills' });
      const generation = runtime.stats().providerGenerations[provider.id];
      watches.get(config)!('rename', join('sessions', 'events.jsonl'));
      expect(runtime.stats().providerGenerations[provider.id]).toBe(generation);
      await expect(
        runtime.getDefinition({
          catalog,
          skillId: catalog.descriptors[0].id,
          actor: 'model',
          reason: 'same Skill after a session write',
          authority: {
            authorityId: 'test-authority',
            digest: 'test-authority-v1',
            allowedCapabilities: [],
          },
        })
      ).resolves.toMatchObject({ definition: { name: 'selected' } });
      writeSkill(missingSkills, 'user', { name: 'user', description: 'user descriptor' });
      watches.get(config)!('rename', 'skills');
      expect(runtime.stats().providerGenerations[provider.id]).toBe(generation + 1);
      const refreshed = await runtime.observe({ id: 'missing-user-skills' });
      expect(refreshed.descriptors.map(item => item.name)).toContain('user');
      expect(watches.has(config)).toBe(false);
      const refreshedGeneration = runtime.stats().providerGenerations[provider.id];
      watches.get(missingSkills)!('change', join('user', 'SKILL.md'));
      expect(runtime.stats().providerGenerations[provider.id]).toBe(refreshedGeneration + 1);
    } finally {
      runtime.dispose();
    }
  });

  test('leaves source precedence to LazySkillRuntime and invalidates cached selections on watch', async () => {
    const root = temporaryRoot();
    const builtin = join(root, 'builtin');
    const project = join(root, 'project');
    writeSkill(builtin, 'shared', {
      name: 'shared',
      description: 'builtin copy',
      body: '# builtin body',
    });
    const projectSkill = writeSkill(project, 'shared', {
      name: 'shared',
      description: 'project copy',
      body: '# project body',
    });
    const watches: Array<{ active: boolean; invalidate: (event: string) => void }> = [];
    const watchFactory: FilesystemSkillWatchFactoryV1 = (_path, invalidate) => {
      const watch = { active: true, invalidate };
      watches.push(watch);
      return { close: () => (watch.active = false) };
    };
    const provider = createFilesystemSkillProviderV1({
      roots: [
        { path: builtin, sourceScope: 'builtin' },
        { path: project, sourceScope: 'project' },
      ],
      watchFactory,
      watchDebounceMs: 0,
    });
    const runtime = new LazySkillRuntime({ providers: [provider] });
    const catalog = await runtime.observe({ id: 'layered-scope' });
    const selected = catalog.descriptors[0];
    const generation = runtime.stats().providerGenerations[provider.id];

    expect(selected).toMatchObject({ name: 'shared', sourceScope: 'project' });
    expect(catalog.shadowDiagnostics).toHaveLength(1);
    const loaded = await runtime.getDefinition({
      catalog,
      skillId: selected.id,
      actor: 'model',
      reason: 'focused test',
      authority: {
        authorityId: 'test-authority',
        digest: 'test-authority-v1',
        allowedCapabilities: [],
      },
    });
    expect(loaded.definition.body).toContain('# project body');

    writeFileSync(
      join(projectSkill, 'SKILL.md'),
      '---\nname: shared\ndescription: project copy updated\n---\n\n# updated project body\n',
      'utf8'
    );
    const activeWatch = watches.find(watch => watch.active);
    expect(activeWatch).toBeDefined();
    activeWatch!.invalidate('change');

    expect(runtime.stats().providerGenerations[provider.id]).toBe(generation + 1);
    await expect(
      runtime.getDefinition({
        catalog,
        skillId: selected.id,
        actor: 'model',
        reason: 'stale request',
        authority: {
          authorityId: 'test-authority',
          digest: 'test-authority-v1',
          allowedCapabilities: [],
        },
      })
    ).rejects.toThrow(StaleSkillCatalogError);

    const refreshed = await runtime.observe({ id: 'layered-scope' });
    expect(refreshed.digest).not.toBe(catalog.digest);
    expect(refreshed.descriptors[0].description).toBe('project copy updated');
    expect(provider.stats().watchInvalidations).toBe(1);
    await runtime.dispose();
    expect(watches.every(watch => !watch.active)).toBe(true);
  });

  test('marks an observation incomplete when frontmatter exceeds its hard prefix bound', async () => {
    const root = temporaryRoot();
    const skillDirectory = join(root, 'oversized-header');
    mkdirSync(skillDirectory, { recursive: true });
    writeFileSync(
      join(skillDirectory, 'SKILL.md'),
      `---\nname: oversized-header\ndescription: ${'x'.repeat(500)}\n---\n# body\n`,
      'utf8'
    );
    const provider = createFilesystemSkillProviderV1({
      roots: [{ path: root, sourceScope: 'configured' }],
      watch: false,
      maxFrontmatterBytes: 64,
    });

    const observation = await provider.list({ id: 'bounded-scope' }, new AbortController().signal);

    expect(observation.complete).toBe(false);
    expect(observation.descriptors).toHaveLength(1);
    expect(observation.descriptors[0]).toMatchObject({ name: 'oversized-header' });
    expect(provider.stats()).toMatchObject({
      frontmatterPrefixBytes: 64,
      definitionReads: 0,
      incompleteObservations: 1,
    });
  });
});
