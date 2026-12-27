/**
 * What a generated service asks for, as the statements it prints (ACCESS-2c-2, ADR-049 §4). The permissions are
 * `requirementsFor`'s (`src/derived/access/requirements.ts`), the function the catalog reads too, so a service and
 * `ACCESS.md` can't say different things. Nothing here names a permission.
 */
import { camelCase } from '../../src/config/file-naming.js';
import { requirementsFor } from '../../src/derived/access/requirements.js';
import { LIVE_VERSION } from '../../src/schema/versions.js';

const quoted = (permission) => `'${permission}'`;

/** A kind's value as an object key. */
const propertyName = (value) => (/^[A-Za-z_$][\w$]*$/.test(value) ? value : quoted(value));

const askFor = (permission) => `this.access.require(${quoted(permission)});`;

/** A link's: asks for one of several ways past, each a permission or a list that goes together. One statement for each permission when there is one way. */
function askAnyOf(asks) {
  if (asks.length === 1) return [asks[0]].flat().map(askFor);
  return [`this.access.requireAny([${asks.map((ask) => (Array.isArray(ask) ? `[${ask.map(quoted).join(', ')}]` : quoted(ask))).join(', ')}]);`];
}

/** The relations of an entity that its own `api.includes` names first in a path: whoever reads it may be shown those, its author says. */
function listedIncludes(definition) {
  const routes = Object.values(definition.api?.includes ?? {});
  return new Set(routes.flatMap((route) => route.paths ?? []).map((path) => camelCase(path.split('.')[0].trim())));
}

/**
 * What an entity's service prints. `definitions` is the whole set, its own among them: a part asks for its owner's
 * permission, and a base may ask for its row's kind's. `children`: a base's kinds, each with its relation key (`relKey`).
 */
export function entityAccessLocals({ definitions, entityName, methods, children }) {
  const requirements = requirementsFor(definitions);
  const checksKinds = methods.some((m) => (requirements.ofMethod(entityName, m) ?? []).some((r) => r.onRowKind !== undefined));
  const kinds = checksKinds ? requirements.kindsAsked(entityName, 'read').map((kind) => children.find((c) => c.name === kind.name).relKey) : [];
  const listed = listedIncludes(definitions.find((d) => d.entity.name === entityName));
  // A version's owner reaches the live one by an edge of its own too.
  const parts = requirements
    .partsReadApart(entityName)
    .flatMap((part) => [camelCase(part.inverse), ...(part.version ? [camelCase(LIVE_VERSION)] : [])])
    .filter((key) => !listed.has(key));
  const refused = [...kinds, ...parts];
  return {
    /** Whether it is a base whose grant doesn't cover its kinds: its operations on a kind's row ask for the kind's too. */
    checksKinds,
    /**
     * What the entity's reads add to the type of their include (`{ image?: never }`, as a child refuses its base's key): not what
     * asks for a read of its own, which its own service gives. That is such a base's kinds, whole, and the versions and logs that
     * keep a `read`, unless `api.includes` lists them. Empty on every other entity.
     */
    readApart: refused.length > 0 ? ` & { ${refused.map((key) => `${key}?: never`).join('; ')} }` : '',
    /** The statements a method starts with, in order. A method with none is no generated one. */
    asks: (method) => {
      const requires = requirements.ofMethod(entityName, method);
      if (requires === null) throw new Error(`[codegen] '${entityName}': the service method '${method.name}' asks for no permission.`);
      return requires.filter((r) => r.onRowKind === undefined && r.askedBy === undefined).map((r) => askFor(r.permission));
    },
    /**
     * What a kind's row asks for beside the base's own permission, as the object the service passes
     * (`{ image: ['image.delete'] }`), and those kinds. Null where the base's own is all there is.
     */
    kindAsks: (method) => {
      const onKinds = (requirements.ofMethod(entityName, method) ?? []).filter((r) => r.onRowKind !== undefined);
      if (onKinds.length === 0) return null;
      const values = [...new Set(onKinds.map((r) => r.onRowKind.value))];
      const askedOf = (value) => onKinds.filter((r) => r.onRowKind.value === value).map((r) => quoted(r.permission)).join(', ');
      return {
        text: `{ ${values.map((value) => `${propertyName(value)}: [${askedOf(value)}]`).join(', ')} }`,
        kinds: values.map(quoted).join(', '),
      };
    },
    /** What every read of its rows asks, a statement for each permission, and those permissions in words. */
    askRead: requirements.of(entityName, 'read').map(askFor),
    readPermission: requirements.of(entityName, 'read').join(' and '),
  };
}

/**
 * What a junction's service prints: each of its methods asks for what the same operation asks
 * through either end's service. `ends` are entity names, and `ask` takes the kind of the end's method.
 */
export function linkAccessLocals({ definitions, ends }) {
  const requirements = requirementsFor(definitions);
  const ask = (kind) => askAnyOf(requirements.ofLink(ends, kind));
  return { ask, askRead: ask('junction_list') };
}
