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
 * `what` is the class or the file that says so; `otherwise`, what to do when nobody generated it.
 */
export function refuseOlderGeneratedCode(what: string, otherwise?: string): never {
  throw new Error(
    `${what}: this app's generated code is from an older codegen, and this version can't run it. ` +
      'Run `codegen entity new --all`, then ' +
      '`codegen junction new --all` if it has junctions, and start it again. ' +
      'Install and generate are one step: never deploy between the two.' +
      (otherwise === undefined ? '' : ` (${otherwise})`),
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

/** The public reads each of the library's service bases has, by its prototype. Each asks for the permission itself (`requireRead`). */
const LIBRARY_READS = new WeakMap<object, readonly string[]>();

/** Said by each of the library's service bases, under its class: the reads it adds. */
export function declareLibraryReads<C extends AnyClass>(base: C, reads: readonly (keyof InstanceType<C> & string)[]): void {
  LIBRARY_READS.set(base.prototype as object, reads);
}

/** What `declareLibraryReads` was told of this class, or null. */
export const libraryReadsOf = (base: AnyClass): readonly string[] | null => LIBRARY_READS.get(base.prototype as object) ?? null;

/**
 * Throw when anything between the library's bases and `owner` replaces a read `owner` has from them: those ask for
 * `permission`, and a version in their place, a method or a field, may answer without asking while `ACCESS.md` says the read is
 * gated (ACCESS-2c-2). Which reads is asked of the classes in the chain, not of what the app's pattern says it extends. And
 * throw when a base class has a field named like a method `owner` declares: it hides the method, and what that asks for.
 */
export function assertInheritedReadsAsk(instance: object, owner: AnyClass, permission: string): void {
  for (const name of Object.getOwnPropertyNames(owner.prototype)) {
    if (name === 'constructor' || !Object.hasOwn(instance, name)) continue;
    throw new Error(
      `${owner.name}: a base class has \`${name}\` as a field, which hides the generated ${owner.name}'s own and what it asks for. ` +
        'Give yours its own name.',
    );
  }
  /** Each name an app's class in the chain has, and what an error calls it: the nearest to `owner` first. */
  const apps = new Map(Object.getOwnPropertyNames(instance).map((field) => [field, `the field \`${field}\` on one of its base classes`]));
  for (let proto = Object.getPrototypeOf(owner.prototype); proto !== null; proto = Object.getPrototypeOf(proto)) {
    const reads = LIBRARY_READS.get(proto as object);
    const by = (proto as { constructor?: { name?: string } }).constructor?.name || 'an anonymous class';
    if (reads === undefined) {
      for (const name of Object.getOwnPropertyNames(proto)) if (!apps.has(name)) apps.set(name, `${by}.${name}`);
      continue;
    }
    // One `owner` declares itself is its own, and asks.
    const replaced = reads.find((read) => apps.has(read) && !Object.hasOwn(owner.prototype, read));
    if (replaced === undefined) continue;
    throw new Error(
      `${owner.name}: ${apps.get(replaced)} replaces a read that asks for ${permission}. Give yours its own name and start it ` +
        `with this.requireRead(), or override it on a subclass of ${owner.name}.`,
    );
  }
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
