/**
 * The generated read surface owns its names (READ-1 §3.4).
 *
 * A generated repository defines `findById` / `findByIds` / `list` itself: their
 * typed `columns` / `with` signatures cannot live on the base (REL-2 §2.1,
 * TS2536), and the shaped read cannot be delegated to `super` (a base or mixin
 * override takes neither option, so the result would no longer be the type the
 * signature promises). The generated service forwards the same three names
 * straight to the repository for the same reason, and defines the entity's API
 * reads (`get`, `page`, and `search` where the YAML declares one; LAYER-2).
 *
 * So an override of one of those names on a class BETWEEN the base and the
 * generated class — a pattern base class, a capability mixin — can never run.
 * That must not be silent: the generated constructor calls
 * {@link assertGeneratedReadsOwned}, which throws at construction, naming the
 * method and the class that overrides it. A SUBCLASS of the generated class is
 * not checked — its override runs.
 *
 * The same check holds the service's writes (LAYER-3b, `BaseService`). It looks
 * at the instance too: a method written as a field (`create = async () => …`) is
 * on no prototype, and would hide the generated one.
 */

/** The base-class read names a generated repository and service define themselves. */
export const GENERATED_READS = ['findById', 'findByIds', 'list'] as const;

/**
 * Refuse code an older codegen generated, in one sentence that says what to do. Package and generated code go together:
 * a new package under old code can't serve, and without this it stops on a missing name or a spread of `undefined`.
 * `what` is the class or the file that says so.
 */
export function refuseOlderGeneratedCode(what: string): never {
  throw new Error(
    `${what}: this app's generated code is from an older codegen, and this version can't run it. ` +
      'Run `codegen relationship new --all` if the app has relationship files, then `codegen entity new --all`, then ' +
      '`codegen junction new --all` if it has junctions, and start it again. ' +
      'Install and generate are one step: never deploy between the two.',
  );
}

/** Any class, abstract or not. */
type AnyClass = abstract new (...args: any[]) => unknown;

/**
 * The first of `methods` that a class between `base` and `owner` (exclusive at both ends) has for itself, and `at`: what
 * an error calls it. `instance` is being constructed by `owner`, so its fields are those classes' (a subclass's come later).
 */
export function overrideBetween<M extends string>(
  instance: object,
  owner: AnyClass,
  base: AnyClass,
  methods: readonly M[],
): { at: string; method: M } | null {
  const field = methods.find((method) => Object.hasOwn(instance, method));
  if (field) return { at: `the field \`${field}\` on one of its base classes`, method: field };
  const found = firstOverride(Object.getPrototypeOf(owner.prototype), base, methods);
  return found && { at: `${found.by}.${found.method}`, method: found.method };
}

/** The first prototype from `from` up to `base` (which is not looked at) that has its own member named in `methods`. */
function firstOverride<M extends string>(from: object | null, base: AnyClass, methods: readonly M[]): { by: string; method: M } | null {
  let proto = from;
  while (proto !== null && proto !== base.prototype) {
    for (const method of methods) {
      if (Object.prototype.hasOwnProperty.call(proto, method)) {
        return { by: (proto as { constructor?: { name?: string } }).constructor?.name || 'an anonymous class', method };
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return null;
}

/**
 * Throw when a class between `base` and `owner` (exclusive at both ends) has its
 * own member named in `reads`: the reads `owner` defines itself. `hint` says
 * where that logic belongs.
 */
export function assertGeneratedReadsOwned(
  instance: object,
  owner: AnyClass,
  base: AnyClass,
  reads: readonly string[],
  hint: string,
): void {
  const found = overrideBetween(instance, owner, base, reads);
  if (!found) return;
  throw new Error(
    `${owner.name}: ${found.at} overrides a read the generated ${owner.name} defines itself, ` +
      `so it would never run (READ-1 §3.4). The generated ${reads.join(' / ')} own those names. ${hint}`,
  );
}

/** The members of a repository that decide which rows its reads see. A link's lists and finders all go through `baseQuery`. */
const ROW_SCOPE = ['scopeAndOn', 'scopeAnd', 'rootFilter', 'scopeConfigFor', 'baseQuery'] as const;

/**
 * Throw when the class of `repository`, or any class between it and `base`, decides for itself which rows the reads see.
 * For the repository of an entity or a link that is a live feed: the feed's rule is printed from the relations manifest,
 * which can't see such an override, so the feed would stream rows the repository hides. Every class is looked at, a subclass
 * of the generated one included: its override runs. So is an override written as a field (`scopeAndOn = () => …`), and
 * `behaviors`, the rule itself, set by a subclass. What it was before that is taken as it is: the generated class sets it
 * when the YAML declares any.
 */
export function assertFeedReadsWhatRepositoryReads(repository: object, base: AnyClass): void {
  // A field is on the object itself. Here it is one of the generated class's bases, which have set theirs.
  const field = ROW_SCOPE.find((member) => Object.hasOwn(repository, member));
  if (field !== undefined) throw narrowsAFeed(repository, `a field named ${field}`);
  const found = firstOverride(Object.getPrototypeOf(repository), base, ROW_SCOPE);
  if (found) throw narrowsAFeed(repository, `${found.by}.${found.method}`);
  // A subclass sets its fields after this, so there is nothing to find yet: they are closed to it. A field compiled to an
  // assignment meets the setter below; one that is defined, the engine's own TypeError, at the subclass's constructor.
  for (const member of [...ROW_SCOPE, 'behaviors']) {
    const own = (repository as Record<string, unknown>)[member];
    Object.defineProperty(repository, member, {
      configurable: false,
      get: () => own,
      set: () => {
        throw narrowsAFeed(repository, `a field named ${member}`);
      },
    });
  }
}

const narrowsAFeed = (repository: object, what: string): Error =>
  new Error(
    `${repository.constructor.name}: its rows are a live feed, and ${what} decides which rows the ` +
      "repository reads. The feed can't see that, so it would stream rows the repository hides. Say the rule in the entity's " +
      "YAML (tenant_scoped, soft_delete, or part_of what decides it), or write 'sync: api' on the entity, which gives it no feed. " +
      "A link's rule and its feed are those of the entities it joins: say it on them.",
  );
