import type { AuthOAuthProviderId, AuthOAuthTransportId } from '@ankhorage/contracts/auth';
import type { AppDeployTargetId } from '@ankhorage/contracts/deploy';
import type { AppEnvironmentId } from '@ankhorage/contracts/environments';

export type DoctorReadinessStatus = 'missing' | 'ready' | 'unsupported';

export interface DoctorReadiness {
  readonly category: 'auth-oauth';
  readonly environment: AppEnvironmentId;
  readonly message: string;
  readonly provider: AuthOAuthProviderId;
  readonly status: DoctorReadinessStatus;
  readonly target: AppDeployTargetId;
  readonly transport: AuthOAuthTransportId;
  readonly callbackScheme?: string;
  readonly hostRequirement?: 'development-or-standalone-build';
}
