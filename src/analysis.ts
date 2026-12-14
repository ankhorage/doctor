import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  areCapabilityCatalogsEqual,
  isCapability,
  isCapabilityCatalog,
  normalizeCapability,
} from '@ankhorage/capability';
import type { Capability } from '@ankhorage/contracts/capability';
import { REPOSITORY_RULE_METADATA } from '@ankhorage/rules-repository';
import { REPOSITORY_RULE_METADATA as LEGACY_REPOSITORY_RULE_METADATA } from '@ankhorage/rules-repository-legacy';
import { uniqueSortedStrings } from '@ankhorage/utility/array';
import { parseSemanticVersion } from '@ankhorage/utility/semver';

import { readCapabilityCatalogAsync } from './capabilityCatalog.js';
import type { DoctorDiagnostic, DoctorPolicyProfile, DoctorRuleId } from './diagnostics.js';
import type { DoctorReadiness } from './readiness.js';
import { getRepositoryRule } from './utils/getRepositoryRule.js';

export type DoctorTargetCheck = 'manifest' | 'package' | 'repo';
export type DoctorTargetMode = 'fix' | 'package' | 'repo' | 'validate';
export type DoctorPlannedChangeKind =
  'create-directory' | 'create-file' | 'update-json' | 'update-text';

export interface DoctorRepositoryMetadataOptions {
  /** A host-context identity failure that must be surfaced instead of guessing managed applicability. */
  readonly applicabilityDiagnostic?: string;
  readonly eligibility?: 'applicable' | 'archived' | 'legacy' | 'third-party';
  readonly enforce?: boolean;
  /**
   * True only when the calling host has established that its target is an enrolled Ankhorage
   * repository.
   */
  readonly managed?: boolean;
  readonly profile?: 'non-source' | 'source';
}

export interface DoctorAnalysisRequest {
  readonly cwd: string;
  readonly inputPath?: string;
  readonly repositoryMetadata?: DoctorRepositoryMetadataOptions;
  /** Explicit host-established migration context for required package-script validation. */
  readonly requiredScriptContract?: 'devtools' | 'legacy';
  readonly mode: DoctorTargetMode;
}

export interface DoctorPlannedChange {
  readonly description: string;
  readonly filePath: string;
  readonly kind: DoctorPlannedChangeKind;
  readonly ruleId: DoctorRuleId;
  readonly safe: boolean;
}

export interface DoctorFixPlan {
  readonly changes: readonly DoctorPlannedChange[];
  readonly diagnostics: readonly DoctorDiagnostic[];
  readonly profile: DoctorPolicyProfile;
  readonly targetPath: string;
}

export interface DoctorAnalysisResult {
  readonly appliedChecks: readonly DoctorTargetCheck[];
  readonly diagnostics: readonly DoctorDiagnostic[];
  readonly fixPlan: DoctorFixPlan | null;
  readonly hasPackageJson: boolean;
  readonly plannedChanges: readonly DoctorPlannedChange[];
  readonly profile: DoctorPolicyProfile;
  readonly readiness?: readonly DoctorReadiness[];
  readonly repoMarkers: readonly string[];
  readonly targetPath: string;
}

interface ProviderInspectionResult {
  readonly capabilities: readonly Capability[];
  readonly capabilitiesValid: boolean;
  readonly commandCapabilities: readonly string[];
  readonly commandPaths: readonly string[];
  readonly handlerPaths: readonly string[];
  readonly sourcePath: string;
}

const REPO_MARKERS = [
  { label: '.git', relativePath: '.git' },
  { label: '.github/workflows', relativePath: path.join('.github', 'workflows') },
  { label: '.changeset', relativePath: '.changeset' },
  { label: 'package.json', relativePath: 'package.json' },
  { label: 'pnpm-workspace.yaml', relativePath: 'pnpm-workspace.yaml' },
  { label: 'bun.lock', relativePath: 'bun.lock' },
  { label: 'bun.lockb', relativePath: 'bun.lockb' },
  { label: 'package-lock.json', relativePath: 'package-lock.json' },
  { label: 'yarn.lock', relativePath: 'yarn.lock' },
] as const;

const PUBLIC_PACKAGE_POLICY = REPOSITORY_RULE_METADATA.publicPackage;

const DEVTOOLS_SCRIPT_CONTRACT_MAJOR = 3;
const RULES_REPOSITORY_SCRIPT_CONTRACT_VERSION = { major: 0, minor: 8 };

const PROVIDER_SOURCE_CANDIDATES = [
  path.join('src', 'ankh.provider.ts'),
  path.join('src', 'ankh.provider.tsx'),
  path.join('src', 'ankh.provider.js'),
  path.join('src', 'ankh.provider.mjs'),
] as const;

export async function analyzeDoctorTarget(
  request: DoctorAnalysisRequest,
): Promise<DoctorAnalysisResult> {
  const targetPath = path.resolve(request.cwd, request.inputPath ?? '.');
  const stats = await statOrNull(targetPath);

  if (stats === null) {
    return createEarlyResult(
      targetPath,
      createDiagnostic({
        code: 'target-not-found',
        message: `Target path does not exist: ${targetPath}`,
        path: targetPath,
        profile: 'unknown',
        ruleId: 'target.path.exists',
        severity: 'error',
      }),
    );
  }

  if (!stats.isDirectory()) {
    return createEarlyResult(
      targetPath,
      createDiagnostic({
        code: 'target-not-directory',
        message: `Target path must be a directory: ${targetPath}`,
        path: targetPath,
        profile: 'unknown',
        ruleId: 'target.path.directory',
        severity: 'error',
      }),
    );
  }

  const repoMarkers = await findRepoMarkers(targetPath);
  const packageJsonPath = path.join(targetPath, 'package.json');
  const hasPackageJson = repoMarkers.includes('package.json');
  const appliedChecks: DoctorTargetCheck[] = [];
  const diagnostics: DoctorDiagnostic[] = [];
  const plannedChanges: DoctorPlannedChange[] = [];

  const packageJson = hasPackageJson ? await readPackageJson(packageJsonPath) : null;
  if (packageJson !== null && packageJson.diagnostic !== null) {
    diagnostics.push(packageJson.diagnostic);
  }

  const profile = detectProfile(repoMarkers, packageJson?.parsed ?? null);

  const shouldRunRepoChecks =
    request.mode === 'repo' ||
    ((request.mode === 'validate' || request.mode === 'fix') && repoMarkers.length > 0);
  const shouldRunPackageChecks =
    request.mode === 'package' ||
    ((request.mode === 'validate' || request.mode === 'fix') && hasPackageJson);

  if (request.mode === 'repo' && repoMarkers.length === 0) {
    diagnostics.push(
      createDiagnostic({
        code: 'unsupported-target',
        message:
          'Target is not a repo/workspace-root candidate because no repo markers were found.',
        path: targetPath,
        profile,
        ruleId: 'target.repo-markers.required',
        severity: 'error',
      }),
    );
  }

  if (request.mode === 'package' && !hasPackageJson) {
    diagnostics.push(
      createDiagnostic({
        code: 'unsupported-target',
        message: 'Target does not contain a readable package.json file.',
        path: packageJsonPath,
        profile,
        ruleId: 'target.package-json.required',
        severity: 'error',
      }),
    );
  }

  if (
    (request.mode === 'validate' || request.mode === 'fix') &&
    repoMarkers.length === 0 &&
    !hasPackageJson
  ) {
    diagnostics.push(
      createDiagnostic({
        code: 'unsupported-target',
        message: 'Target is neither a repo/workspace-root candidate nor a package root.',
        path: targetPath,
        profile,
        ruleId: 'target.profile.supported',
        severity: 'error',
      }),
    );
  }

  if (shouldRunRepoChecks && repoMarkers.length > 0) {
    appliedChecks.push('repo');
    diagnostics.push(
      ...(await analyzeRepoPolicy({
        packageJson: packageJson?.parsed ?? null,
        plannedChanges,
        profile,
        repoMarkers,
        targetPath,
      })),
    );
  }

  if (shouldRunPackageChecks && hasPackageJson) {
    appliedChecks.push('package');
    diagnostics.push(
      ...(await analyzePackagePolicy({
        packageJson: packageJson?.parsed ?? null,
        packageJsonPath,
        plannedChanges,
        profile,
        requiredScriptContract: request.requiredScriptContract,
        targetPath,
      })),
    );
  }

  const fixPlan =
    request.mode === 'fix'
      ? {
          changes: plannedChanges,
          diagnostics,
          profile,
          targetPath,
        }
      : null;

  return {
    appliedChecks,
    diagnostics,
    fixPlan,
    hasPackageJson,
    plannedChanges,
    profile,
    repoMarkers,
    targetPath,
  };
}

async function analyzeRepoPolicy(request: {
  readonly packageJson: Record<string, unknown> | null;
  readonly plannedChanges: DoctorPlannedChange[];
  readonly profile: DoctorPolicyProfile;
  readonly repoMarkers: readonly string[];
  readonly targetPath: string;
}): Promise<DoctorDiagnostic[]> {
  const diagnostics: DoctorDiagnostic[] = [];

  if (request.profile === 'public-package') {
    for (const artifact of PUBLIC_PACKAGE_POLICY.requiredRepoPaths) {
      if (
        artifact.ruleId === 'repo.changelog.required' &&
        (await hasPendingPackageReleaseChangesetAsync(
          request.targetPath,
          request.packageJson?.name,
        ))
      ) {
        continue;
      }
      await maybeRequirePath(
        diagnostics,
        request.plannedChanges,
        request.targetPath,
        artifact.path,
        artifact.ruleId,
        artifact.kind === 'file' ? 'create-file' : 'create-directory',
      );
    }
  }

  if (request.profile === 'integration-monorepo') {
    if (!request.repoMarkers.includes('package.json')) {
      diagnostics.push(
        createDiagnostic({
          code: 'missing-path',
          message: 'The integration monorepo root must include a package.json file.',
          path: path.join(request.targetPath, 'package.json'),
          profile: request.profile,
          ruleId: 'target.package-json.required',
          severity: 'error',
        }),
      );
    }

    if (request.packageJson !== null) {
      if (request.packageJson.ankh !== undefined) {
        diagnostics.push(
          createDiagnostic({
            code: 'field-invalid',
            message:
              'The integration monorepo root must not publish top-level package.json.ankh metadata.',
            path: path.join(request.targetPath, 'package.json'),
            profile: request.profile,
            ruleId: 'integration.package.ankh.disallowed',
            severity: 'error',
          }),
        );
      }

      if (request.packageJson.private !== true) {
        diagnostics.push(
          createDiagnostic({
            code: 'field-invalid',
            message: 'The integration monorepo root must remain private.',
            path: path.join(request.targetPath, 'package.json'),
            profile: request.profile,
            ruleId: 'integration.package.private.required',
            severity: 'error',
          }),
        );
      }

      if (!Array.isArray(request.packageJson.workspaces)) {
        diagnostics.push(
          createDiagnostic({
            code: 'field-missing',
            message: 'The integration monorepo root must declare workspaces.',
            path: path.join(request.targetPath, 'package.json'),
            profile: request.profile,
            ruleId: 'integration.package.workspaces.required',
            severity: 'error',
          }),
        );
      }
    }
  }

  return diagnostics;
}

/*** Keep the release-owned changelog optional only while a real package Changeset can generate it. */
async function hasPendingPackageReleaseChangesetAsync(
  rootPath: string,
  packageName: unknown,
): Promise<boolean> {
  if (typeof packageName !== 'string' || packageName.trim() === '') return false;
  const changesetDirectory = path.join(rootPath, '.changeset');
  const entries = await fs
    .readdir(changesetDirectory, { withFileTypes: true })
    .catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    });
  const sources = entries.filter(
    (entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'README.md',
  );
  const matches = await Promise.all(
    sources.map(async (entry) => {
      const text = await fs.readFile(path.join(changesetDirectory, entry.name), 'utf8');
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1];
      if (frontmatter === undefined) return false;
      const releaseEntries = ['patch', 'minor', 'major'].flatMap((level) => [
        `'${packageName}': ${level}`,
        `"${packageName}": ${level}`,
        `${packageName}: ${level}`,
      ]);
      return frontmatter.split(/\r?\n/u).some((line) => releaseEntries.includes(line.trim()));
    }),
  );
  return matches.includes(true);
}

async function analyzePackagePolicy(request: {
  readonly packageJson: Record<string, unknown> | null;
  readonly packageJsonPath: string;
  readonly plannedChanges: DoctorPlannedChange[];
  readonly profile: DoctorPolicyProfile;
  readonly requiredScriptContract: DoctorAnalysisRequest['requiredScriptContract'];
  readonly targetPath: string;
}): Promise<DoctorDiagnostic[]> {
  if (request.packageJson === null) {
    return [];
  }

  const diagnostics: DoctorDiagnostic[] = [];
  const { packageJson } = request;

  if (request.profile === 'public-package') {
    requirePublicPackageFields({
      diagnostics,
      packageJson,
      packageJsonPath: request.packageJsonPath,
      profile: request.profile,
    });
  }

  if (request.profile !== 'public-package') {
    return diagnostics.concat(
      await validateAnkhMetadataAndProvider({
        diagnostics,
        packageJson,
        packageJsonPath: request.packageJsonPath,
        plannedChanges: request.plannedChanges,
        profile: request.profile,
        targetPath: request.targetPath,
      }),
    );
  }

  if (packageJson.private === true) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message: 'Public package profiles must not set private: true.',
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.privateDisallowedRuleId),
      }),
    );
  }

  if (
    packageJson.type !== undefined &&
    packageJson.type !== PUBLIC_PACKAGE_POLICY.packageType.value
  ) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message: `package.json "type" must be "${PUBLIC_PACKAGE_POLICY.packageType.value}".`,
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.packageType.ruleId),
      }),
    );
  }

  const { publishConfig } = packageJson;
  if (
    isRecord(publishConfig) &&
    publishConfig.access !== PUBLIC_PACKAGE_POLICY.publishAccess.value
  ) {
    diagnostics.push(
      createDiagnostic({
        code: isNonEmptyString(publishConfig.access) ? 'field-invalid' : 'field-missing',
        message: `package.json publishConfig.access must exist and equal "${PUBLIC_PACKAGE_POLICY.publishAccess.value}".`,
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.publishAccess.ruleId),
      }),
    );
  }

  if (!isNonEmptyString(packageJson.packageManager)) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-missing',
        message: 'package.json must define a Bun-aligned packageManager field.',
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.packageManager.requiredRuleId),
      }),
    );
    request.plannedChanges.push(
      createPlannedChange({
        description: `Add packageManager: "bun@${Bun.version}" to package.json.`,
        filePath: request.packageJsonPath,
        kind: 'update-json',
        ruleId: PUBLIC_PACKAGE_POLICY.packageManager.requiredRuleId,
      }),
    );
  } else if (!packageJson.packageManager.startsWith('bun@')) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message: 'package.json packageManager must be Bun-aligned, for example "bun@1.x".',
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.packageManager.bunRuleId),
      }),
    );
  }

  const scripts = isRecord(packageJson.scripts) ? packageJson.scripts : null;
  for (const requirement of requiredScriptsForPackage(
    packageJson,
    request.requiredScriptContract,
  )) {
    if (scripts === null || !isNonEmptyString(scripts[requirement.name])) {
      diagnostics.push(
        createDiagnostic({
          code: 'missing-script',
          message: `Missing required package script: ${requirement.name}`,
          path: request.packageJsonPath,
          profile: request.profile,
          ...repositoryRuleFields(requirement.ruleId),
        }),
      );
    }
  }

  const devDependencies = isRecord(packageJson.devDependencies)
    ? packageJson.devDependencies
    : null;
  const dependencies = isRecord(packageJson.dependencies) ? packageJson.dependencies : null;
  if (!hasDependency(dependencies, 'typescript') && !hasDependency(devDependencies, 'typescript')) {
    diagnostics.push(
      createDiagnostic({
        code: 'missing-dependency',
        message: 'Public package repos must declare TypeScript in dependencies or devDependencies.',
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.dependencyRules.typescript),
      }),
    );
  }

  const changesetsDependencyDiagnostic = createChangesetsDependencyDiagnostic({
    dependencies,
    devDependencies,
    packageJson,
    packageJsonPath: request.packageJsonPath,
    profile: request.profile,
  });
  if (changesetsDependencyDiagnostic !== null) {
    diagnostics.push(changesetsDependencyDiagnostic);
  }

  if (!hasDependency(devDependencies, '@types/bun')) {
    diagnostics.push(
      createDiagnostic({
        code: 'missing-dependency',
        message: 'Public package repos must declare @types/bun in devDependencies.',
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.dependencyRules.bunTypes),
      }),
    );
  }

  if (!hasDependency(devDependencies, '@types/node')) {
    diagnostics.push(
      createDiagnostic({
        code: 'missing-dependency',
        message: 'Public package repos must declare @types/node in devDependencies.',
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.dependencyRules.nodeTypes),
      }),
    );
  }

  if (expectsDevtools(packageJson) && !hasDependency(devDependencies, '@ankhorage/devtools')) {
    diagnostics.push(
      createDiagnostic({
        code: 'missing-dependency',
        message:
          'This package consumes shared Ankhorage lint/format/knip tooling and must declare @ankhorage/devtools.',
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.dependencyRules.devtools),
      }),
    );
  }

  if (
    packageJson.name !== '@ankhorage/paradox' &&
    (await expectsParadox(request.targetPath, packageJson)) &&
    !hasDependency(devDependencies, '@ankhorage/paradox')
  ) {
    diagnostics.push(
      createDiagnostic({
        code: 'missing-dependency',
        message: 'This package owns Paradox docs generation and must declare @ankhorage/paradox.',
        path: request.packageJsonPath,
        profile: request.profile,
        ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.dependencyRules.paradox),
      }),
    );
  }

  return diagnostics.concat(
    await validateAnkhMetadataAndProvider({
      diagnostics,
      packageJson,
      packageJsonPath: request.packageJsonPath,
      plannedChanges: request.plannedChanges,
      profile: request.profile,
      targetPath: request.targetPath,
    }),
  );
}

/*** Resolve the one required-script contract from host context or the declared Devtools toolchain. */
function requiredScriptsForPackage(
  packageJson: Record<string, unknown>,
  explicitContract: DoctorAnalysisRequest['requiredScriptContract'],
) {
  const contract = explicitContract ?? requiredScriptContractForToolchain(packageJson);
  return contract === 'legacy'
    ? LEGACY_REPOSITORY_RULE_METADATA.publicPackage.requiredScripts
    : PUBLIC_PACKAGE_POLICY.requiredScripts;
}

/*** Select the Devtools owner contract from its canonical Rules Repository declaration. */
function requiredScriptContractForToolchain(
  packageJson: Record<string, unknown>,
): 'devtools' | 'legacy' {
  if (packageJson.name === '@ankhorage/devtools') {
    return isRulesRepositoryScriptNamespace(packageJson) ? 'devtools' : 'legacy';
  }
  return semanticVersionMajor(findDevtoolsVersion(packageJson)) >= DEVTOOLS_SCRIPT_CONTRACT_MAJOR
    ? 'devtools'
    : 'legacy';
}

/*** Find the declared Devtools toolchain version from the supported manifest dependency fields. */
function findDevtoolsVersion(packageJson: Record<string, unknown>): unknown {
  const dependencies = isRecord(packageJson.dependencies) ? packageJson.dependencies : {};
  const devDependencies = isRecord(packageJson.devDependencies) ? packageJson.devDependencies : {};
  return devDependencies['@ankhorage/devtools'] ?? dependencies['@ankhorage/devtools'];
}

/*** Determine whether Devtools declares the Rules Repository release that introduced its namespace. */
function isRulesRepositoryScriptNamespace(packageJson: Record<string, unknown>): boolean {
  const dependencies = isRecord(packageJson.dependencies) ? packageJson.dependencies : {};
  const version = dependencies['@ankhorage/rules-repository'];
  if (typeof version !== 'string') return false;
  const parsed = parseSemanticVersion(version.startsWith('^') ? version.slice(1) : version);
  return (
    parsed !== null &&
    (parsed.major > RULES_REPOSITORY_SCRIPT_CONTRACT_VERSION.major ||
      (parsed.major === RULES_REPOSITORY_SCRIPT_CONTRACT_VERSION.major &&
        parsed.minor >= RULES_REPOSITORY_SCRIPT_CONTRACT_VERSION.minor))
  );
}

/*** Return a declared exact or caret-range semantic-version major, or a non-matching sentinel. */
function semanticVersionMajor(value: unknown): number {
  if (typeof value !== 'string') return -1;
  const parsed = parseSemanticVersion(value.startsWith('^') ? value.slice(1) : value);
  return parsed?.major ?? -1;
}

function createChangesetsDependencyDiagnostic(request: {
  readonly dependencies: Record<string, unknown> | null;
  readonly devDependencies: Record<string, unknown> | null;
  readonly packageJson: Record<string, unknown>;
  readonly packageJsonPath: string;
  readonly profile: DoctorPolicyProfile;
}): DoctorDiagnostic | null {
  const dependencyDeclared = hasDependency(request.dependencies, '@changesets/cli');
  const devDependencyDeclared = hasDependency(request.devDependencies, '@changesets/cli');
  const isDevtoolsOwner = request.packageJson.name === '@ankhorage/devtools';
  const placementIsCurrent = isDevtoolsOwner
    ? dependencyDeclared && !devDependencyDeclared
    : !dependencyDeclared && !devDependencyDeclared;

  if (placementIsCurrent) {
    return null;
  }

  return createDiagnostic({
    code: isDevtoolsOwner ? 'missing-dependency' : 'field-invalid',
    message: isDevtoolsOwner
      ? '@ankhorage/devtools must publish @changesets/cli in dependencies, not devDependencies.'
      : 'Public package repos must not declare @changesets/cli directly; @ankhorage/devtools owns Changesets execution.',
    path: request.packageJsonPath,
    profile: request.profile,
    ...repositoryRuleFields(PUBLIC_PACKAGE_POLICY.dependencyRules.changesets),
  });
}

async function validateAnkhMetadataAndProvider(request: {
  readonly diagnostics: readonly DoctorDiagnostic[];
  readonly packageJson: Record<string, unknown>;
  readonly packageJsonPath: string;
  readonly plannedChanges: DoctorPlannedChange[];
  readonly profile: DoctorPolicyProfile;
  readonly targetPath: string;
}): Promise<DoctorDiagnostic[]> {
  const diagnostics: DoctorDiagnostic[] = [];
  const metadata = request.packageJson.ankh;
  const catalog = await readCapabilityCatalogAsync(
    request.targetPath,
    request.packageJson.exports,
    isRecord(metadata) ? metadata.capabilities : undefined,
  );
  const providerPackage =
    (isRecord(metadata) && isNonEmptyString(metadata.provider)) ||
    (await isProviderPackage(request.targetPath));

  if (providerPackage && metadata === undefined) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-missing',
        message: 'Provider packages must define package.json.ankh metadata.',
        path: request.packageJsonPath,
        profile: request.profile,
        ruleId: 'package.ankh.required-for-provider',
        severity: 'error',
      }),
    );
    request.plannedChanges.push(
      createPlannedChange({
        description:
          'Add a package.json.ankh block describing the implemented provider category, provider path, and capabilities.',
        filePath: request.packageJsonPath,
        kind: 'update-json',
        ruleId: 'package.ankh.required-for-provider',
      }),
    );
    return diagnostics;
  }

  if (metadata === undefined) {
    if (catalog.path !== null) {
      diagnostics.push(
        createDiagnostic({
          code: 'field-missing',
          message: 'A public capability catalog requires package.json.ankh discovery metadata.',
          path: request.packageJsonPath,
          profile: request.profile,
          ruleId: 'package.ankh.required-for-capability-catalog',
          severity: 'error',
        }),
      );
    }
    return diagnostics;
  }

  const metadataValidation = validateAnkhMetadataShape(
    metadata,
    providerPackage,
    catalog.path !== null,
  );
  if (metadataValidation !== null) {
    diagnostics.push(
      createDiagnostic({
        code: 'invalid-ankh-metadata',
        message: metadataValidation,
        path: request.packageJsonPath,
        profile: request.profile,
        ruleId: 'package.ankh.present.valid-shape',
        severity: 'error',
      }),
    );
    return diagnostics;
  }

  if (!isRecord(metadata)) {
    return diagnostics;
  }

  const metadataCapabilities = readCapabilities(metadata.capabilities);
  const metadataIdsAreUnique = isCapabilityCatalog(metadataCapabilities);
  if (!metadataIdsAreUnique) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message: 'package.json.ankh capabilities must not contain duplicate capability ids.',
        path: request.packageJsonPath,
        profile: request.profile,
        ruleId: 'package.ankh.capabilities.unique',
        severity: 'error',
      }),
    );
  }

  if (catalog.path !== null && catalog.capabilities === null) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message: `The public capability catalog is invalid: ${catalog.reason}`,
        path: catalog.path,
        profile: request.profile,
        ruleId: 'package.ankh.capabilities.catalog.valid',
        severity: 'error',
      }),
    );
  } else if (
    catalog.capabilities !== null &&
    metadataIdsAreUnique &&
    !areCapabilityCatalogsEqual(metadataCapabilities, catalog.capabilities)
  ) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message:
          'package.json.ankh capabilities must match the canonical public CAPABILITIES catalog exactly.',
        path: request.packageJsonPath,
        profile: request.profile,
        ruleId: 'package.ankh.capabilities.match-catalog',
        severity: 'error',
      }),
    );
  }

  if (!providerPackage) {
    return diagnostics;
  }

  if (!isRecord(metadata) || !isNonEmptyString(metadata.provider)) {
    diagnostics.push(
      createDiagnostic({
        code: 'invalid-ankh-metadata',
        message: 'Provider package metadata must define a package-relative provider path.',
        path: request.packageJsonPath,
        profile: request.profile,
        ruleId: 'package.ankh.provider-path.required',
        severity: 'error',
      }),
    );
    return diagnostics;
  }

  const inspection = await inspectProviderSource({
    metadataProviderPath: metadata.provider,
    packageRoot: request.targetPath,
    profile: request.profile,
  });

  if (inspection.diagnostic !== null) {
    diagnostics.push(inspection.diagnostic);
    return diagnostics;
  }

  if (inspection.result === null) {
    return diagnostics;
  }

  const providerCapabilities = inspection.result.capabilities;
  const commandCapabilities = uniqueSortedStrings(inspection.result.commandCapabilities);
  const providerCapabilitiesMatch =
    inspection.result.capabilitiesValid &&
    (catalog.capabilities === null
      ? catalog.path === null &&
        areCapabilityCatalogsEqual(metadataCapabilities, providerCapabilities)
      : providerCapabilities.every((providerCapability) =>
          catalog.capabilities.some((catalogCapability) =>
            areCapabilityCatalogsEqual([providerCapability], [catalogCapability]),
          ),
        ));

  if (!providerCapabilitiesMatch) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message:
          catalog.capabilities === null && catalog.path === null
            ? 'package.json.ankh capabilities must match the implemented provider capability descriptors exactly.'
            : 'Provider capabilities must be valid, unique descriptors contained identically in the canonical public CAPABILITIES catalog.',
        path: request.packageJsonPath,
        profile: request.profile,
        ruleId: 'package.ankh.capabilities.match-provider',
        severity: 'error',
      }),
    );
  }

  if (
    !commandCapabilities.every((commandCapability) =>
      providerCapabilities.some((capability) => capability.id === commandCapability),
    )
  ) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message: 'Every provider command must reference a capability published by the provider.',
        path: inspection.result.sourcePath,
        profile: request.profile,
        ruleId: 'provider.commands.match-capabilities',
        severity: 'error',
      }),
    );
  }

  if (!sameStringSet(inspection.result.commandPaths, inspection.result.handlerPaths)) {
    diagnostics.push(
      createDiagnostic({
        code: 'field-invalid',
        message: 'Every provider command descriptor must have a matching handler path.',
        path: inspection.result.sourcePath,
        profile: request.profile,
        ruleId: 'provider.commands.match-handlers',
        severity: 'error',
      }),
    );
  }

  return diagnostics;
}

async function inspectProviderSource(request: {
  readonly metadataProviderPath: string;
  readonly packageRoot: string;
  readonly profile: DoctorPolicyProfile;
}): Promise<{
  readonly diagnostic: DoctorDiagnostic | null;
  readonly result: ProviderInspectionResult | null;
}> {
  const sourcePath = await resolveProviderSourcePath(
    request.packageRoot,
    request.metadataProviderPath,
  );
  if (sourcePath === null) {
    return {
      diagnostic: createDiagnostic({
        code: 'provider-source-missing',
        message:
          'Provider package metadata is present, but no provider source file could be resolved for inspection.',
        path: request.packageRoot,
        profile: request.profile,
        ruleId: 'provider.source.required',
        severity: 'error',
      }),
      result: null,
    };
  }

  try {
    const importedModule: unknown = await import(pathToFileURL(sourcePath).href);
    const provider = isRecord(importedModule) ? importedModule.default : undefined;
    if (!isRecord(provider)) {
      return {
        diagnostic: createDiagnostic({
          code: 'provider-source-import-failed',
          message: 'Provider source default export must be an object.',
          path: sourcePath,
          profile: request.profile,
          ruleId: 'provider.source.importable',
          severity: 'error',
        }),
        result: null,
      };
    }

    const capabilitiesValid = isCapabilityCatalog(provider.capabilities);
    const capabilities = readCapabilities(provider.capabilities);
    const commands = Array.isArray(provider.commands) ? provider.commands : [];
    const handlers = Array.isArray(provider.handlers) ? provider.handlers : [];

    const commandCapabilities = commands.flatMap((command) =>
      isRecord(command) && isNonEmptyString(command.capability) ? [command.capability] : [],
    );
    const commandPaths = commands.flatMap((command) => {
      const pathValue = isRecord(command) ? command.path : undefined;
      return isStringTuple(pathValue) ? [pathValue.join(' ')] : [];
    });
    const handlerPaths = handlers.flatMap((handler) => {
      const pathValue = isRecord(handler) ? handler.path : undefined;
      const handlerFunction = isRecord(handler) ? handler.handler : undefined;
      return isStringTuple(pathValue) && typeof handlerFunction === 'function'
        ? [pathValue.join(' ')]
        : [];
    });

    return {
      diagnostic: null,
      result: {
        capabilities,
        capabilitiesValid,
        commandCapabilities,
        commandPaths,
        handlerPaths,
        sourcePath,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      diagnostic: createDiagnostic({
        code: 'provider-source-import-failed',
        message: `Failed to import provider source: ${message}`,
        path: sourcePath,
        profile: request.profile,
        ruleId: 'provider.source.importable',
        severity: 'error',
      }),
      result: null,
    };
  }
}

async function resolveProviderSourcePath(
  packageRoot: string,
  metadataProviderPath: string,
): Promise<string | null> {
  const candidates = new Set<string>();
  candidates.add(path.resolve(packageRoot, metadataProviderPath));

  if (metadataProviderPath.startsWith('./dist/') && metadataProviderPath.endsWith('.js')) {
    const relativeStem = metadataProviderPath.slice('./dist/'.length, -'.js'.length);
    candidates.add(path.resolve(packageRoot, 'src', `${relativeStem}.ts`));
    candidates.add(path.resolve(packageRoot, 'src', `${relativeStem}.tsx`));
    candidates.add(path.resolve(packageRoot, 'src', `${relativeStem}.js`));
    candidates.add(path.resolve(packageRoot, 'src', `${relativeStem}.mjs`));
  }

  for (const providerSourceCandidate of PROVIDER_SOURCE_CANDIDATES) {
    candidates.add(path.resolve(packageRoot, providerSourceCandidate));
  }

  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  return null;
}

async function findRepoMarkers(targetPath: string): Promise<readonly string[]> {
  return (
    await Promise.all(
      REPO_MARKERS.map(async (marker) =>
        (await pathExists(path.join(targetPath, marker.relativePath))) ? marker.label : null,
      ),
    )
  ).filter((marker): marker is (typeof REPO_MARKERS)[number]['label'] => marker !== null);
}

async function readPackageJson(packageJsonPath: string): Promise<{
  readonly diagnostic: DoctorDiagnostic | null;
  readonly parsed: Record<string, unknown> | null;
}> {
  let parsed: unknown;

  try {
    parsed = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as unknown;
  } catch (error) {
    return {
      diagnostic: createDiagnostic({
        code: 'invalid-package-json',
        message: createInvalidPackageJsonMessage(error),
        path: packageJsonPath,
        profile: 'unknown',
        ruleId: 'target.package-json.required',
        severity: 'error',
      }),
      parsed: null,
    };
  }

  if (!isRecord(parsed)) {
    return {
      diagnostic: createDiagnostic({
        code: 'invalid-package-json',
        message: 'package.json must contain a JSON object.',
        path: packageJsonPath,
        profile: 'unknown',
        ruleId: 'target.package-json.required',
        severity: 'error',
      }),
      parsed: null,
    };
  }

  return {
    diagnostic: null,
    parsed,
  };
}

function detectProfile(
  repoMarkers: readonly string[],
  packageJson: Record<string, unknown> | null,
): DoctorPolicyProfile {
  if (packageJson !== null) {
    if (packageJson.name === 'ankhorage4') {
      return 'integration-monorepo';
    }

    if (isNonEmptyString(packageJson.name) && packageJson.name.startsWith('@ankhorage/')) {
      return packageJson.private === true ? 'unknown' : 'public-package';
    }
  }

  if (repoMarkers.length > 0) {
    return 'unknown';
  }

  return 'unknown';
}

async function isProviderPackage(targetPath: string): Promise<boolean> {
  for (const candidate of PROVIDER_SOURCE_CANDIDATES) {
    if (await pathExists(path.join(targetPath, candidate))) {
      return true;
    }
  }

  return false;
}

/*** Validate every generic public-package metadata field from canonical Policy. */
function requirePublicPackageFields(request: {
  readonly diagnostics: DoctorDiagnostic[];
  readonly packageJson: Record<string, unknown>;
  readonly packageJsonPath: string;
  readonly profile: DoctorPolicyProfile;
}): void {
  for (const requirement of PUBLIC_PACKAGE_POLICY.requiredFields) {
    const input = {
      diagnostics: request.diagnostics,
      fieldName: requirement.name,
      packageJson: request.packageJson,
      packageJsonPath: request.packageJsonPath,
      profile: request.profile,
      ruleId: requirement.ruleId,
    };

    switch (requirement.kind) {
      case 'non-empty-string':
        requireNonEmptyStringField(input);
        break;
      case 'record':
        requireRecordField(input);
        break;
      case 'string-array':
        requireStringArrayField(input);
        break;
    }
  }
}

async function maybeRequirePath(
  diagnostics: DoctorDiagnostic[],
  plannedChanges: DoctorPlannedChange[],
  rootPath: string,
  relativePath: string,
  ruleId:
    | 'repo.changelog.required'
    | 'repo.changeset.required'
    | 'repo.license.required'
    | 'repo.readme.required'
    | 'repo.workflows.required',
  kind: DoctorPlannedChangeKind,
): Promise<void> {
  const absolutePath = path.join(rootPath, relativePath);
  if (await pathExists(absolutePath)) {
    return;
  }

  diagnostics.push(
    createDiagnostic({
      code: 'missing-path',
      message: `Missing expected repo artifact: ${relativePath}`,
      path: absolutePath,
      profile: 'public-package',
      ...repositoryRuleFields(ruleId),
    }),
  );
  plannedChanges.push(
    createPlannedChange({
      description: `Create missing ${relativePath}.`,
      filePath: absolutePath,
      kind,
      ruleId,
    }),
  );
}

function requireNonEmptyStringField(request: {
  readonly diagnostics: DoctorDiagnostic[];
  readonly fieldName: string;
  readonly packageJson: Record<string, unknown>;
  readonly packageJsonPath: string;
  readonly profile: DoctorPolicyProfile;
  readonly ruleId: DoctorRuleId;
}): void {
  if (isNonEmptyString(request.packageJson[request.fieldName])) {
    return;
  }

  request.diagnostics.push(
    createDiagnostic({
      code: 'field-missing',
      message: `package.json must define a non-empty "${request.fieldName}" field.`,
      path: request.packageJsonPath,
      profile: request.profile,
      ...repositoryRuleFields(request.ruleId),
    }),
  );
}

function requireRecordField(request: {
  readonly diagnostics: DoctorDiagnostic[];
  readonly fieldName: string;
  readonly packageJson: Record<string, unknown>;
  readonly packageJsonPath: string;
  readonly profile: DoctorPolicyProfile;
  readonly ruleId: DoctorRuleId;
}): void {
  if (isRecord(request.packageJson[request.fieldName])) {
    return;
  }

  request.diagnostics.push(
    createDiagnostic({
      code: 'field-missing',
      message: `package.json must define an object "${request.fieldName}" field.`,
      path: request.packageJsonPath,
      profile: request.profile,
      ...repositoryRuleFields(request.ruleId),
    }),
  );
}

function requireStringArrayField(request: {
  readonly diagnostics: DoctorDiagnostic[];
  readonly fieldName: string;
  readonly packageJson: Record<string, unknown>;
  readonly packageJsonPath: string;
  readonly profile: DoctorPolicyProfile;
  readonly ruleId: DoctorRuleId;
}): void {
  if (readStringArray(request.packageJson[request.fieldName]).length > 0) {
    return;
  }

  request.diagnostics.push(
    createDiagnostic({
      code: 'field-missing',
      message: `package.json must define a non-empty string array "${request.fieldName}" field.`,
      path: request.packageJsonPath,
      profile: request.profile,
      ...repositoryRuleFields(request.ruleId),
    }),
  );
}

async function expectsParadox(
  targetPath: string,
  packageJson: Record<string, unknown>,
): Promise<boolean> {
  const scripts = isRecord(packageJson.scripts) ? packageJson.scripts : null;
  const docsScript = scripts?.docs;
  if (
    isNonEmptyString(docsScript) &&
    (docsScript.includes('paradox') || docsScript.includes('@ankhorage/paradox'))
  ) {
    return true;
  }

  return (
    (await pathExists(path.join(targetPath, 'paradox.config.ts'))) ||
    (await pathExists(path.join(targetPath, 'src', 'readme-usage.ts')))
  );
}

function expectsDevtools(packageJson: Record<string, unknown>): boolean {
  const scripts = isRecord(packageJson.scripts) ? packageJson.scripts : null;
  if (scripts === null) {
    return false;
  }

  return Object.values(scripts).some(
    (scriptValue) =>
      isNonEmptyString(scriptValue) &&
      (scriptValue.includes('ankhorage-eslint') ||
        scriptValue.includes('ankhorage-prettier') ||
        scriptValue.includes('ankhorage-knip')),
  );
}

function hasDependency(
  dependencyMap: Record<string, unknown> | null,
  dependencyName: string,
): boolean {
  return dependencyMap !== null && isNonEmptyString(dependencyMap[dependencyName]);
}

function validateAnkhMetadataShape(
  value: unknown,
  providerPackage: boolean,
  hasPublicCapabilityCatalog: boolean,
): string | null {
  if (!isRecord(value)) {
    return 'package.json "ankh" metadata must be an object when present.';
  }

  if (!isNonEmptyString(value.category)) {
    return 'package.json "ankh.category" must be a non-empty string.';
  }

  if (
    providerPackage &&
    !(isNonEmptyString(value.provider) && isPackageRelativeProviderPath(value.provider))
  ) {
    return 'Provider package metadata must define a package-relative "./..." provider path.';
  }

  if (
    !providerPackage &&
    value.provider !== undefined &&
    !(value.provider === null || isPackageRelativeProviderPath(value.provider))
  ) {
    return 'Non-provider package metadata, when present, must use null or a package-relative "./..." provider value.';
  }

  if ((providerPackage || hasPublicCapabilityCatalog) && !Array.isArray(value.capabilities)) {
    return 'package.json "ankh.capabilities" must be an array of canonical Capability descriptors.';
  }

  if (
    value.capabilities !== undefined &&
    (!Array.isArray(value.capabilities) ||
      value.capabilities.some((capability) => !isCapability(capability)))
  ) {
    return 'package.json "ankh.capabilities" must be an array of canonical Capability descriptors.';
  }

  return null;
}

function createEarlyResult(targetPath: string, diagnostic: DoctorDiagnostic): DoctorAnalysisResult {
  return {
    appliedChecks: [],
    diagnostics: [diagnostic],
    fixPlan: null,
    hasPackageJson: false,
    plannedChanges: [],
    profile: 'unknown',
    repoMarkers: [],
    targetPath,
  };
}

/*** Return canonical rule id and severity from the repository Rules provider. */
function repositoryRuleFields(ruleId: DoctorRuleId): Pick<DoctorDiagnostic, 'ruleId' | 'severity'> {
  const rule = getRepositoryRule(ruleId);
  return { ruleId: rule.id, severity: rule.severity };
}

function createDiagnostic(diagnostic: DoctorDiagnostic): DoctorDiagnostic {
  return diagnostic;
}

function createPlannedChange(change: Omit<DoctorPlannedChange, 'safe'>): DoctorPlannedChange {
  return {
    ...change,
    safe: true,
  };
}

function createInvalidPackageJsonMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `package.json contains invalid JSON: ${message}`;
}

async function pathExists(targetPath: string): Promise<boolean> {
  return (await statOrNull(targetPath)) !== null;
}

async function statOrNull(targetPath: string) {
  try {
    return await fs.stat(targetPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }

    throw error;
  }
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code === 'ENOENT'
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isPackageRelativeProviderPath(value: unknown): value is string {
  return isNonEmptyString(value) && value.startsWith('./');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringTuple(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isNonEmptyString) : [];
}

/*** Read and normalize canonical Capability descriptors from untrusted metadata. */
function readCapabilities(value: unknown): Capability[] {
  return Array.isArray(value) ? value.filter(isCapability).map(normalizeCapability) : [];
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = uniqueSortedStrings(left);
  const rightSet = uniqueSortedStrings(right);
  return (
    leftSet.length === rightSet.length && leftSet.every((value, index) => value === rightSet[index])
  );
}
