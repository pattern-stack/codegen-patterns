# Custom fields: tags, a choice, a number and a date

Purchases, to which each workspace adds fields of its own while the app runs. The three files in `entities/` are all of it: no table of
tags, no JSON column. How it works, and what is refused: `consumer-skills/entities/custom-fields.md`.

| File | What it is |
|---|---|
| `purchase.yaml` | The record, with `custom_fields: true`. All three are in `context: work`, which the identity install lets every member read and change |
| `field_definition.yaml` | The fields: a key, a label, a type |
| `field_option.yaml` | The options of a choice. A tag is one |
| `requests.sh` | Every step over HTTP |

## In a new app on Hono

```bash
codegen project init --wiring pattern-stack --http hono
codegen subsystem install identity              # users, workspaces, who belongs to which; the tenant is workspace_id
cp <here>/entities/*.yaml entities/
codegen entity new --all                        # says what to paste for who may do what
drizzle-kit generate && drizzle-kit migrate
```

Bind a sign-in as `identity/principal-source.ts` says, start the app, and:

```bash
AUTH='<your sign-in header>' WORKSPACE=<a workspace of yours> ./requests.sh
```

Without workspaces, take `tenant_scoped` and `workspace_id` out of all three: then there is one set of fields for everybody.
