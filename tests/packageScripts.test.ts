import { describe, expect, test } from 'bun:test';

import { REPOSITORY_RULE_METADATA } from '@ankhorage/rules-repository';

import { analyzeDoctorTarget } from '../src/index.js';

import { createDoctorFixture } from './testSupport.js';

describe('public package script policy', () => {
  test('accepts the legacy contract for the pre-major Devtools toolchain', async () => {
    const fixture = await createDoctorFixture({
      packageJson: createPublicPackageJson({
        'knip:check': 'ankhorage-knip',
      }),
      withChangelog: true,
      withChangeset: true,
      withLicense: true,
      withReadme: true,
      extraFiles: createCanonicalWorkflowFiles(),
    });

    const result = await analyzeDoctorTarget({ cwd: fixture, mode: 'validate' });

    expect(result.diagnostics).toEqual([]);
  });

  test('accepts public packages without a dedicated standalone test script', async () => {
    const packageJson = createPublicPackageJson({
      'knip:check': 'ankhorage-knip',
    });
    const { scripts } = packageJson;
    delete scripts['test:standalone'];
    const fixture = await createDoctorFixture({
      packageJson,
      withChangelog: true,
      withChangeset: true,
      withLicense: true,
      withReadme: true,
      extraFiles: createCanonicalWorkflowFiles(),
    });

    const result = await analyzeDoctorTarget({ cwd: fixture, mode: 'validate' });

    expect(result.diagnostics).toEqual([]);
  });

  test('rejects the obsolete knip script when knip:check is missing', async () => {
    const fixture = await createDoctorFixture({
      packageJson: createPublicPackageJson({
        knip: 'ankhorage-knip',
      }),
    });

    const result = await analyzeDoctorTarget({ cwd: fixture, mode: 'fix' });
    const diagnostic = result.diagnostics.find(
      (entry) => entry.ruleId === 'package.scripts.knip.required',
    );

    expect(diagnostic?.message).toBe('Missing required package script: knip:check');
    expect(result.fixPlan?.diagnostics).toContainEqual(diagnostic);
  });
});

describe('Devtools owner script policy', () => {
  test('uses the Devtools owner canonical Rules Repository contract before PR #1150', async () => {
    const fixture = await createDoctorFixture({
      packageJson: createDevtoolsOwnerPackageJson('^0.7.0'),
      withChangelog: true,
      withChangeset: true,
      withLicense: true,
      withReadme: true,
      extraFiles: createCanonicalWorkflowFiles(),
    });

    const result = await analyzeDoctorTarget({ cwd: fixture, mode: 'validate' });

    expect(result.diagnostics).toEqual([]);
  });

  test('uses the Devtools owner canonical Rules Repository contract from PR #1150', async () => {
    const fixture = await createDoctorFixture({
      packageJson: createDevtoolsOwnerPackageJson('^0.8.0', true),
      withChangelog: true,
      withChangeset: true,
      withLicense: true,
      withReadme: true,
      extraFiles: createCanonicalWorkflowFiles(),
    });

    const result = await analyzeDoctorTarget({ cwd: fixture, mode: 'validate' });

    expect(result.diagnostics).toEqual([]);
  });
});

describe('Devtools script namespace policy', () => {
  test('accepts the published Devtools namespace for the major Devtools toolchain', async () => {
    const fixture = await createDoctorFixture({
      packageJson: createNamespacedPublicPackageJson('^3.0.0'),
      withChangelog: true,
      withChangeset: true,
      withLicense: true,
      withReadme: true,
      extraFiles: createCanonicalWorkflowFiles(),
    });

    const result = await analyzeDoctorTarget({ cwd: fixture, mode: 'validate' });

    expect(result.diagnostics).toEqual([]);
  });

  test('does not accept legacy scripts merely because they are present for a major Devtools toolchain', async () => {
    const fixture = await createDoctorFixture({
      packageJson: createPublicPackageJson({ 'knip:check': 'ankhorage-knip' }, '^3.0.0'),
    });

    const result = await analyzeDoctorTarget({ cwd: fixture, mode: 'validate' });
    const diagnostic = result.diagnostics.find(
      (entry) => entry.ruleId === 'package.scripts.lint.required',
    );

    expect(diagnostic?.message).toBe('Missing required package script: devtools:lint:check');
    expect(diagnostic?.severity).toBe('error');
  });

  test('uses explicit migration context when the host has already established the target contract', async () => {
    const fixture = await createDoctorFixture({
      packageJson: createNamespacedPublicPackageJson('^2.18.6'),
      withChangelog: true,
      withChangeset: true,
      withLicense: true,
      withReadme: true,
      extraFiles: createCanonicalWorkflowFiles(),
    });

    const result = await analyzeDoctorTarget({
      cwd: fixture,
      mode: 'validate',
      requiredScriptContract: 'devtools',
    });

    expect(result.diagnostics).toEqual([]);
  });
});

function createCanonicalWorkflowFiles(): Readonly<Record<string, string>> {
  const workflow = (name: string) =>
    `name: ${name}\n\njobs:\n  validate:\n    steps:\n      - uses: oven-sh/setup-bun@v2\n        with:\n          bun-version: '${REPOSITORY_RULE_METADATA.runtime.bun.version}'\n`;

  return Object.fromEntries(
    REPOSITORY_RULE_METADATA.runtime.bun.workflowTargets.map(({ path }, index) => [
      path,
      workflow(index === 0 ? 'CI' : 'Release'),
    ]),
  );
}

function createNamespacedPublicPackageJson(devtoolsVersion: string) {
  const packageJson = createPublicPackageJson({}, devtoolsVersion);
  const { scripts } = packageJson;
  const legacyScriptNames = [
    'changeset',
    'changeset:status',
    'format',
    'format:check',
    'knip:check',
    'lint',
    'lint:fix',
    'version-packages',
  ];
  const scriptsWithoutLegacyNames = Object.fromEntries(
    Object.entries(scripts).filter(([scriptName]) => !legacyScriptNames.includes(scriptName)),
  );
  const canonicalScripts = Object.fromEntries(
    REPOSITORY_RULE_METADATA.publicPackage.requiredScripts.map(({ name }) => [
      name,
      'bun run canonical-script',
    ]),
  );

  packageJson.scripts = { ...scriptsWithoutLegacyNames, ...canonicalScripts };

  return packageJson;
}

function createDevtoolsOwnerPackageJson(
  rulesRepositoryVersion: string,
  namespacedScripts = false,
): Record<string, unknown> & { scripts: Record<string, string> } {
  const packageJson = namespacedScripts
    ? createNamespacedPublicPackageJson('^2.18.6')
    : createPublicPackageJson({ 'knip:check': 'ankhorage-knip' }, '^2.18.6');
  const { ['@ankhorage/devtools']: _devtools, ...devDependencies } = packageJson.devDependencies;
  const scripts = namespacedScripts
    ? packageJson.scripts
    : {
        ...packageJson.scripts,
        'knip:check': 'bun src/cli/bin/knip.ts check',
        'lint:fix': 'bun src/cli/bin/eslint.ts apply',
        lint: 'bun src/cli/bin/eslint.ts check',
        format: 'bun src/cli/bin/prettier.ts apply',
        'format:check': 'bun src/cli/bin/prettier.ts check',
      };

  return {
    ...packageJson,
    name: '@ankhorage/devtools',
    dependencies: {
      '@changesets/cli': '^3.0.0',
      '@ankhorage/rules-repository': rulesRepositoryVersion,
    },
    devDependencies,
    scripts,
  };
}

type PublicPackageJson = Record<string, unknown> & {
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
};

function createPublicPackageJson(
  knipScript: Readonly<Record<string, string>>,
  devtoolsVersion = '^1.8.0',
): PublicPackageJson {
  return {
    name: '@ankhorage/devtools-synchronized-fixture',
    version: '1.0.0',
    description: 'Devtools 1.8.0 synchronized public package fixture.',
    license: 'MIT',
    type: 'module',
    repository: {
      type: 'git',
      url: 'git+https://github.com/ankhorage/devtools-synchronized-fixture.git',
    },
    homepage: 'https://github.com/ankhorage/devtools-synchronized-fixture#readme',
    bugs: {
      url: 'https://github.com/ankhorage/devtools-synchronized-fixture/issues',
    },
    keywords: ['ankhorage', 'fixture'],
    files: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
    exports: {
      '.': './dist/index.js',
    },
    publishConfig: {
      access: 'public',
    },
    scripts: {
      build: 'bun x tsc -p tsconfig.build.json',
      typecheck: 'bun x tsc --noEmit -p tsconfig.json',
      lint: 'ankhorage-eslint . --max-warnings=0',
      'lint:fix': 'ankhorage-eslint . --fix --max-warnings=0',
      format: 'ankhorage-prettier --write .',
      'format:check': 'ankhorage-prettier --check .',
      test: 'bun test',
      'test:standalone': 'bun test tests/standaloneContract.test.ts',
      docs: 'echo docs',
      changeset: 'changeset',
      'changeset:status': 'changeset status --since=origin/main',
      'version-packages': 'changeset version',
      ...knipScript,
    },
    devDependencies: {
      '@ankhorage/devtools': devtoolsVersion,
      '@types/bun': REPOSITORY_RULE_METADATA.runtime.bun.typesRange,
      '@types/node': '^25.6.0',
      typescript: '^5.9.3',
    },
    packageManager: REPOSITORY_RULE_METADATA.runtime.bun.packageManager,
  };
}
