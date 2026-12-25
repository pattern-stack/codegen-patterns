# OPENAPI-GROUPS: the API document's groups

Status: built. The smoke checks over the served documents (Hono smoke, junction smoke) have not been run.

The served OpenAPI document lists its tags and groups them by bounded context, on both targets, with nothing
hand-written in the app.

## What the document carries

- `tags`: `{ name, description? }` for every tag an operation carries. An entity's tag is its `plural:`; the
  description is its `description:`, left out when it has none.
- `x-tagGroups`: `{ name, tags }` per group. Every tag is in exactly one group and no group is empty.
- Every operation has a tag.

## Where the facts come from

One derivation over the whole entity set (`src/derived/api/openapi-groups.ts`): which entities have routes is read
from the API surface (`api: false` has none). The group's name is the entity's `context:` made readable
(`sales_entities` is `Sales entities`); groups are sorted by context, tags by plural. An entity with no context is in
`Other`, which comes last. Two contexts that read the same (in any case), or one called `other`, are one group.

`entity new` and `junction new` write the facts to `<generated>/openapi-groups.ts`, the same file on both targets
(`project init` writes it empty). Nothing reads YAML when the app starts.

## Putting them into a document

`withTagGroups(document, OPENAPI_GROUPS)` (`runtime/shared/openapi/tag-groups.ts`, no Nest import) returns a new
document and leaves its argument alone. It takes care of what the generator cannot know: an operation with no tag is
given `Other`, and a tag no group has lands in `Other`. A tag or group nothing carries is not listed. An entry the
document already has for a tag is kept, key by key, and takes the generated description when it has none of its own.
An `x-tagGroups` the document already has is replaced by the generated groups.

Hono's `createApp` calls it on the document it serves; Nest's scaffolded `main.ts` calls it before
`SwaggerModule.setup`, so `/docs-json` and Swagger's page both have it. An existing Nest app adds the call itself.

Junctions have no routes. A `relationship:` module's Nest controller has no tag of the generator's own (Swagger
derives one from its class name), so its operations land in `Other`.

Swagger UI knows nothing of `x-tagGroups`, so the page of the API document draws them with a plugin (HONO-2 §4), on Hono
and on Nest. No option, and nothing more in the generated files.
