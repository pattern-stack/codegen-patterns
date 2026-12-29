/**
 * OpenApiRegistry — collects Zod schemas and path specs, emits a
 * complete `OpenAPIObject` on `build()` (OPENAPI-1).
 *
 * Each registered schema becomes a component through Zod 4's own
 * `z.toJSONSchema` (OpenAPI 3.0 target, the schema's input side — what a
 * client sends). No peer dependency (ZOD-1; it was `@anatine/zod-openapi`,
 * which reads only Zod 3).
 *
 * The registry is the single source of truth consumed by OPENAPI-2
 * (generated DTOs register their Zod schemas at module init), OPENAPI-3
 * (controller decorators reference those schemas), and OPENAPI-4
 * (Swagger UI bootstrap calls `build()` once at startup).
 */
import { z } from 'zod';

import { ERROR_RESPONSE_SCHEMA_NAME, errorResponseSchema } from './error-response.dto';
import { DuplicateSchemaError } from './errors';

export type HttpMethod = 'get' | 'post' | 'patch' | 'delete' | 'put';

/**
 * OpenAPI path spec. Structurally compatible with `openapi3-ts`'s
 * `OperationObject` but typed loosely here because the peer type package
 * isn't installed as a direct dep — consumers supply whatever their
 * codegen emits.
 */
export interface PathSpec {
  summary?: string;
  description?: string;
  operationId?: string;
  tags?: string[];
  parameters?: unknown[];
  requestBody?: unknown;
  responses?: Record<string, unknown>;
  security?: unknown[];
  [key: string]: unknown;
}

export interface OpenAPIInfo {
  title: string;
  version: string;
  description?: string;
}

/** Minimal OpenAPIObject shape: the document assembly is ours. */
export interface OpenAPIObject {
  openapi: string;
  info: OpenAPIInfo;
  paths: Record<string, Record<string, PathSpec>>;
  components: {
    schemas: Record<string, unknown>;
    /** Present when a scheme is registered (`registerSecurityScheme`): what an operation's `security` names. */
    securitySchemes?: Record<string, unknown>;
  };
}

/**
 * What a client sends for `schema`, as JSON Schema: a component of the OpenAPI
 * document (`openapi-3.0`), or the plain dialect an MCP client reads
 * (`draft-2020-12`, MCP-1). A JSON value: a date has no JSON form, so it is
 * written as the string a client sends (`format: date-time`), and the
 * per-document `$schema` key is dropped. A schema whose meta has `sentAs` is
 * shown as that form and its description, and nothing else: it takes more
 * than a client should send, or says it in too many words (DATE-1).
 */
export function inputJsonSchema(schema: z.ZodType, target: 'openapi-3.0' | 'draft-2020-12'): Record<string, unknown> {
  const { $schema: _dialect, ...component } = z.toJSONSchema(schema, {
    target,
    io: 'input',
    unrepresentable: 'any',
    override: ({ zodSchema, jsonSchema }) => {
      if (jsonSchema.sentAs !== undefined) {
        showAs(jsonSchema as Record<string, unknown>, jsonSchema.sentAs as Record<string, unknown>);
      } else if (zodSchema._zod.def.type === 'date') {
        Object.assign(jsonSchema, { type: 'string', format: 'date-time' });
      } else if (jsonSchema.format === 'date') {
        // A row's day is `z.iso.date()`, whose 200-character pattern says nothing `format` doesn't.
        delete jsonSchema.pattern;
      }
    },
  }) as Record<string, unknown>;
  return component;
}

/** `schema` in place, as `form` and its description alone. Whether it may be `null` is said around it, by Zod. */
function showAs(schema: Record<string, unknown>, form: Record<string, unknown>): void {
  const { description } = schema;
  for (const key of Object.keys(schema)) delete schema[key];
  Object.assign(schema, form, description === undefined ? {} : { description });
}

export class OpenApiRegistry {
  private zodSchemas = new Map<string, z.ZodType>();
  private pathEntries = new Map<string, Map<HttpMethod, PathSpec>>();
  private securitySchemes = new Map<string, unknown>();

  constructor() {
    // Auto-register the shared error response schema so controllers that
    // reference `#/components/schemas/ErrorResponseDto` always resolve
    // (OPENAPI-3). Consumers can `reset()` + re-register in tests.
    this.zodSchemas.set(ERROR_RESPONSE_SCHEMA_NAME, errorResponseSchema);
  }

  registerSchema(name: string, schema: z.ZodType): void {
    if (this.zodSchemas.has(name)) {
      throw new DuplicateSchemaError(name);
    }
    this.zodSchemas.set(name, schema);
  }

  /**
   * The Zod schema registered under `name` — what a request body named by `#/components/schemas/<name>` is
   * validated with. The OpenAPI smoke gate parses each component's `example` through it.
   */
  schemaNamed(name: string): z.ZodType | undefined {
    return this.zodSchemas.get(name);
  }

  /** A security scheme an operation's `security` names (`bearer`, as Nest's `DocumentBuilder.addBearerAuth()` adds it). */
  registerSecurityScheme(name: string, scheme: unknown): void {
    this.securitySchemes.set(name, scheme);
  }

  registerPath(path: string, method: HttpMethod, spec: PathSpec): void {
    let methods = this.pathEntries.get(path);
    if (!methods) {
      methods = new Map();
      this.pathEntries.set(path, methods);
    }
    methods.set(method, spec);
  }

  /**
   * Emit the full OpenAPI document.
   *
   * OpenAPI version is pinned to `3.0.3` — Swagger UI tooling is most
   * stable on 3.0.x (see OPENAPI-PHASE-1-PLAN §Four locked decisions).
   * This is the registry's own document: the Nest target serves only its
   * components (inside `DocumentBuilder`'s `3.0.0` document), and the Hono
   * app serves it inside the same envelope (`nestOpenApiDocument`,
   * `runtime/http/hono.ts`), so both apps' `/docs-json` say `3.0.0`.
   */
  async build(info: OpenAPIInfo): Promise<OpenAPIObject> {
    const schemas: Record<string, unknown> = {};
    for (const [name, zodSchema] of this.zodSchemas) {
      schemas[name] = inputJsonSchema(zodSchema, 'openapi-3.0');
    }

    const paths: Record<string, Record<string, PathSpec>> = {};
    for (const [path, methods] of this.pathEntries) {
      const methodMap: Record<string, PathSpec> = {};
      for (const [method, spec] of methods) {
        methodMap[method] = spec;
      }
      paths[path] = methodMap;
    }

    return {
      openapi: '3.0.3',
      info,
      paths,
      components: {
        schemas,
        ...(this.securitySchemes.size > 0 ? { securitySchemes: Object.fromEntries(this.securitySchemes) } : {}),
      },
    };
  }

  /**
   * Test helper — clears registered schemas and paths, then re-seeds the
   * core `ErrorResponseDto` entry so post-reset state matches the
   * invariant established in the constructor.
   */
  reset(): void {
    this.zodSchemas.clear();
    this.pathEntries.clear();
    this.securitySchemes.clear();
    this.zodSchemas.set(ERROR_RESPONSE_SCHEMA_NAME, errorResponseSchema);
  }
}
