/**
 * The `model.<provider>` limiters (J-3 §1.7): each model provider an app's agent steps call is one limiter, whose rate
 * is that provider's setting (`JOBS_MODEL_<PROVIDER>_CALLS_PER_MINUTE`). An agent step's model call that names its
 * provider takes it (`seams.model(request, fn, { provider })`), per tenant or for every run as the job's profile says.
 * Nest-free: the pattern-stack `jobs` system and the Nest `JobsEngineModule` take the same rows.
 */
import type { LimiterConfig } from '@pattern-stack/jobs/ports';

/** The limiter a provider's model calls take. */
export const modelLimiterName = (provider: string): string => `model.${provider}`;

/** Calls in flight per provider: the rate is the setting; this only bounds what waits on it at once. */
const MODEL_IN_FLIGHT = 6;

/** Each provider's limiter from its rate setting (a positive number, as text, the way settings read). */
export function modelLimiters(rates: Readonly<Record<string, string | number>>): Record<string, LimiterConfig> {
  const out: Record<string, LimiterConfig> = {};
  for (const [provider, rate] of Object.entries(rates)) {
    const callsPerMinute = Number(rate);
    if (!(Number.isFinite(callsPerMinute) && callsPerMinute > 0))
      throw new Error(`jobs: the ${provider} model rate must be a positive number of calls per minute, not ${rate}`);
    out[modelLimiterName(provider)] = { inFlight: MODEL_IN_FLIGHT, callsPerMinute };
  }
  return out;
}
