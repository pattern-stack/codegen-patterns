/**
 * The jobs engine's agent wiring (J-3 §1.7), printed once for both hosts: each model provider's `model.<provider>`
 * limiter, rated by its setting, beside the app's pools, and the per-run spend ceiling. The pattern-stack `jobs`
 * system reads each setting from the settings system; Nest's `JobsEngineModule.forRoot` reads it from the env. Each
 * host passes how it reads a row; the rows, their names and their defaults are `jobsAgentSettings`'s.
 */
import {
	JOBS_MAX_USD_PER_RUN_ENV,
	jobsAgentSettings,
	jobsModelRateEnv,
	type ProjectSetting,
} from '../../derived/settings/index.js';

/** A jobs setting as the host reads it: its env var, group, key and default. */
export type AgentSettingRow = Pick<ProjectSetting, 'env' | 'group' | 'key' | 'default'>;

/** The `limiters` and `maxUsdPerRun` expressions; null when the project lists no providers (both are as they were). */
export interface JobsAgentWiring {
	limiters: string;
	maxUsdPerRun: string | null;
	/** Whether the host imports `modelLimiters`. */
	modelLimiters: boolean;
}

export function jobsAgentWiring(providers: readonly string[], read: (row: AgentSettingRow) => string): JobsAgentWiring {
	const rows = jobsAgentSettings(providers);
	if (!rows.length) return { limiters: 'jobLimiters', maxUsdPerRun: null, modelLimiters: false };
	const rowOf = (env: string): AgentSettingRow => {
		const row = rows.find((r) => r.env === env);
		if (!row) throw new Error(`[codegen] jobs: no setting is read from ${env}`);
		return row;
	};
	const rates = providers.map((p) => `${JSON.stringify(p)}: ${read(rowOf(jobsModelRateEnv(p)))}`).join(', ');
	return {
		limiters: `{ ...jobLimiters, ...modelLimiters({ ${rates} }) }`,
		maxUsdPerRun: `Number(${read(rowOf(JOBS_MAX_USD_PER_RUN_ENV))})`,
		modelLimiters: true,
	};
}
