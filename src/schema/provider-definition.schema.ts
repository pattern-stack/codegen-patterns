import { z } from "./zod";

/**
 * Provider Definition Schema (RFC-0001 §1)
 *
 * Providers are first-class declarative artifacts living at
 * `definitions/providers/<provider>.yaml`, flat and sibling to
 * `definitions/entities/`. They are the single source of provider truth —
 * auth strategy, API client, and the surfaces a provider serves —
 * superseding ADR-034's `codegen.config.yaml providers:` block.
 *
 * This module owns the *intra-file* contract (shape + within-file rules such
 * as "scopes required iff oauth2" and the `import-path#Export` reference
 * format). *Cross-file* rules — slug uniqueness across the providers dir,
 * `surfaces[]` ⊆ the union of entity `surface:` declarations, and the
 * pre-flight resolution of `auth.strategy` / `client.class` against real
 * exports on disk — live in `src/parser/validate-providers.ts`, because they
 * need the whole provider set and filesystem access that a single-file Zod
 * parse does not have.
 *
 * D1 scope: schema + validation only. Provider/adapter emission is D2+.
 */

// ============================================================================
// Import reference (`import-path#Export`)
// ============================================================================

/**
 * `auth.strategy` and `client.class` are written as `import-path#Export`, e.g.
 * `@app/integrations/providers/google/google-oauth.strategy#GoogleOAuthStrategy`.
 *
 * The schema validates the *format* only: a non-empty path, a single `#`, and
 * a valid JS identifier for the export. Whether that export actually exists is
 * a codegen-time, filesystem-bound check performed pre-flight by
 * `validateProviders()` (RFC-0001 §1 "Validation (pre-flight)").
 */
export const IMPORT_REF_RE = /^[^#\s]+#[A-Za-z_$][A-Za-z0-9_$]*$/;

const ImportRefSchema = z
  .string()
  .regex(
    IMPORT_REF_RE,
    "must be an 'import-path#Export' reference (e.g. '@app/foo/bar.strategy#BarStrategy')",
  );

/**
 * Split an `import-path#Export` reference into its two halves. Assumes the ref
 * has already passed `IMPORT_REF_RE` (single `#`, valid identifier).
 */
export function parseImportRef(ref: string): { path: string; exportName: string } {
  const hash = ref.indexOf("#");
  return { path: ref.slice(0, hash), exportName: ref.slice(hash + 1) };
}

// ============================================================================
// Auth
// ============================================================================

/**
 * `auth.type` gates which sub-fields are required. `scopes` is required iff
 * `oauth2`. The `…` in RFC-0001 §1 signals this enum will grow as new auth
 * shapes land; additions go here.
 */
export const AuthTypeSchema = z.enum(["oauth2", "api-key", "app-password"]);

export type AuthType = z.infer<typeof AuthTypeSchema>;

/** Whether a provider of this type has a page to send a person to, and so can have the routes that connect an account (AUTH-2). */
export const HAS_CONSENT_PAGE: Readonly<Record<AuthType, boolean>> = { oauth2: true, "api-key": false, "app-password": false };

const AuthSchema = z
  .object({
    type: AuthTypeSchema,
    // Class implementing the auth subsystem's strategy contract (ADR-031).
    // Pre-flight verified against a real export at codegen time.
    strategy: ImportRefSchema,
    // Required (and non-empty) iff type === 'oauth2'; see refine below.
    scopes: z.array(z.string()).optional(),
    // AUTH-2, oauth2 only: false for a provider nobody connects (client credentials, or connect routes of the app's own),
    // which gets no `GET /auth/<slug>/connect` or `/callback` from the generated app.
    connect: z.boolean().optional(),
  })
  .strict()
  .refine((a) => a.connect === undefined || HAS_CONSENT_PAGE[a.type], {
    message:
      "auth.connect is only for auth.type 'oauth2': no other provider has a page to send anybody to",
    path: ["connect"],
  })
  .refine(
    (a) => a.type !== "oauth2" || (a.scopes !== undefined && a.scopes.length > 0),
    {
      message:
        "auth.scopes is required and must be non-empty when auth.type is 'oauth2'",
      path: ["scopes"],
    },
  );

// ============================================================================
// Client
// ============================================================================

const ClientSchema = z
  .object({
    // API client class. Pre-flight verified against a real export.
    class: ImportRefSchema,
    base_url: z.string().url("client.base_url must be an absolute URL"),
  })
  .strict();

// ============================================================================
// Display (frontend catalog metadata)
// ============================================================================

/**
 * Presentation metadata consumed ONLY by the frontend providers-catalog
 * emission (`emit-providers.ts`) — never by backend provider/adapter codegen.
 * `category` joins to `frontend.catalog.categories[].id` in
 * `codegen.config.yaml`; providers without a category are exported in the
 * flat `PROVIDERS` list but appear in no catalog group.
 */
const DisplaySchema = z
  .object({
    category: z.string().optional(),
    blurb: z.string().optional(),
    // Sub-line shown on an unconnected ("available") tile.
    hint: z.string().optional(),
  })
  .strict();

// ============================================================================
// Full Provider Definition
// ============================================================================

/**
 * One provider setting (SET-1): a value the app reads at startup. `env` defaults to `<SLUG>_<NAME>` upper snake case;
 * no `default` means required; `secret` marks a credential (masked, blank in `.env.example`, what sops encrypts).
 */
export const ProviderSettingSchema = z
  .object({
    env: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/, "settings.<name>.env must be an UPPER_SNAKE_CASE environment variable name")
      .optional(),
    secret: z.boolean().optional(),
    // One line: it is printed into settings.ts (a string literal) and .env.example (after `# ENV=`).
    default: z
      .string()
      .refine((d) => !/[\r\n\u2028\u2029]/.test(d), "settings.<name>.default must be one line")
      .optional(),
    description: z.string().optional(),
  })
  .strict()
  .refine((s) => !(s.secret && s.default !== undefined), {
    message: "a secret setting has no default (put a dev value in .env, not the YAML)",
    path: ["default"],
  });

export type ProviderSetting = z.infer<typeof ProviderSettingSchema>;

export const ProviderDefinitionSchema = z
  .object({
    // Provider id — the canonical string used as detection: keys, audit rows,
    // subscription rows. kebab/lower; unique across definitions/providers/
    // (uniqueness is a cross-file check in validate-providers.ts).
    slug: z
      .string()
      .regex(
        /^[a-z][a-z0-9-]*$/,
        "slug must be kebab-case lower (e.g. 'google', 'hubspot')",
      ),
    display_name: z.string().optional(),
    // Lifecycle: 'active' providers drive backend provider/adapter emission
    // and require auth + client. 'planned' providers are roadmap stubs — they
    // appear in the frontend catalog (as unconnectable tiles) but are skipped
    // by all backend emission and by the surface/import cross-checks, so a
    // stub can exist before its surface has entities or its strategy/client
    // are written.
    status: z.enum(["active", "planned"]).default("active"),
    // Frontend catalog presentation (see DisplaySchema).
    display: DisplaySchema.optional(),
    // Required iff status === 'active'; see superRefine below.
    auth: AuthSchema.optional(),
    client: ClientSchema.optional(),
    // Surfaces this provider serves (ADR-0006: surfaces span contexts — one
    // Google OAuth feeds calendar+mail+transcript). Each must reference a real
    // `surface:` declared on some entity; that cross-check is in
    // validate-providers.ts (skipped for 'planned'). Non-empty enforced here.
    surfaces: z
      .array(z.string())
      .min(1, "surfaces must list at least one surface"),
    // Optional auth lifecycle hints consumed by provider-module emission (D2).
    // `refresh_behavior` is left as a free string in D1 — its domain firms up
    // when D2 consumes it; carrying it now keeps the YAML lossless.
    /**
     * The values this provider's classes need at startup (SET-1), keyed by snake_case name. `client.base_url` is
     * always one (`base_url`); an entry here overrides it.
     */
    settings: z
      .record(
        z.string().regex(/^[a-z][a-z0-9_]*$/, "a setting name is snake_case (e.g. 'client_id')"),
        ProviderSettingSchema,
      )
      .optional(),
    token_lifetime: z.number().int().positive().optional(),
    refresh_behavior: z.string().optional(),
  })
  .strict()
  .superRefine((def, ctx) => {
    if (def.status === "active") {
      if (!def.auth) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "auth is required when status is 'active'",
          path: ["auth"],
        });
      }
      if (!def.client) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "client is required when status is 'active'",
          path: ["client"],
        });
      }
    }
  });

export type ProviderDefinition = z.infer<typeof ProviderDefinitionSchema>;

/**
 * An 'active' provider with auth + client guaranteed present (enforced by the
 * schema's superRefine). Backend emission paths filter to this shape via
 * {@link isActiveProvider}.
 */
export type ActiveProviderDefinition = ProviderDefinition & {
  status: "active";
  auth: NonNullable<ProviderDefinition["auth"]>;
  client: NonNullable<ProviderDefinition["client"]>;
};

/**
 * Narrow a parsed definition to the active (emittable) shape. An absent
 * `status` counts as active — the schema defaults it, but definitions
 * constructed directly (tests, programmatic callers) may omit it.
 */
export function isActiveProvider(
  def: ProviderDefinition,
): def is ActiveProviderDefinition {
  return def.status !== "planned";
}

// ============================================================================
// Validation Helpers
// ============================================================================

export function validateProviderDefinition(data: unknown): ProviderDefinition {
  return ProviderDefinitionSchema.parse(data);
}

export function safeValidateProviderDefinition(data: unknown): {
  success: boolean;
  data?: ProviderDefinition;
  error?: z.ZodError;
} {
  const result = ProviderDefinitionSchema.safeParse(data);
  if (result.success) {
    return { success: true, data: result.data };
  }
  return { success: false, error: result.error };
}
