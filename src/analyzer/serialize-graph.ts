/**
 * Serializes a DomainGraph to plain JSON (converts Maps to Records).
 *
 * Used by the CLI `codegen project graph` command to produce JSON
 * that the schema-graph-viewer can consume via its SchemaAdapter.
 */
import { holdsKey, ownsTarget, type RelationshipType } from '../schema/relationship-kinds';
import { inheritsRelationId } from '../schema/inheritance.js';
import { linkEndsOf, type LinkEnds } from '../schema/links.js';
import type {
  DomainGraph,
  ParsedEntity,
  ParsedField,
  ParsedRelationship,
} from './types';

export interface SerializedDomainGraph {
  entities: Record<string, SerializedEntity>;
  edges: SerializedEdge[];
}

export interface SerializedEntity {
  name: string;
  plural: string;
  table: string;
  pattern?: string;
  patterns?: string[];
  patternConfig?: Record<string, unknown>;
  fields: Record<string, SerializedField>;
  relationships: Record<string, SerializedRelationship>;
  behaviors: string[];
  /** `inherits:` (RFC-0006): this entity is a child of `base`, as the kind value `as`. Absent on a base or a plain entity. */
  inherits?: { base: string; as: string; /** The derived surface's id for this relation (`inheritsRelationId`). */ relationId: string };
  /** This entity is a link (`linkEndsOf`): the two entities it joins, the same one twice for a self-link. Absent otherwise. */
  linkEnds?: LinkEnds;
  queries?: Array<{ by: string[]; unique?: boolean; order?: string }>;
  sourcePath: string;
}

export interface SerializedField {
  name: string;
  type: string;
  required: boolean;
  nullable: boolean;
  unique: boolean;
  index: boolean;
  foreignKey?: { table: string; column: string };
  choices?: string[];
}

export interface SerializedRelationship {
  name: string;
  type: RelationshipType;
  target: string;
  foreignKey: string;
  inverse?: string;
  through?: string;
  resolved: boolean;
  /** CAP-2 — set when this relationship was derived from a `roles:` entry. */
  role?: string;
  /** The parsed `on_delete:` (ADR-021); `restrict` by default. */
  onDelete?: 'restrict' | 'cascade' | 'set_null' | 'no_action';
  /**
   * The relationship-kinds table's facts (ADR-048 §2), so a reader of the payload never compares a type literal:
   * the foreign key is on this entity (`belongs_to`, `part_of`), and this entity is a part of the target (`part_of`).
   */
  holdsKey: boolean;
  owns: boolean;
  /** `cross_tenant: true` (KEY-1): the reference may point outside its row's tenant. Absent when it is held to it. */
  crossTenant?: true;
}

export interface SerializedEdge {
  from: string;
  to: string;
  relationship: SerializedRelationship;
  cardinality: '1:1' | '1:N' | 'N:1';
  bidirectional: boolean;
}

function serializeFields(fields: Map<string, ParsedField>): Record<string, SerializedField> {
  const result: Record<string, SerializedField> = {};
  for (const [key, f] of fields) {
    result[key] = {
      name: f.name,
      type: f.type,
      required: f.required,
      nullable: f.nullable,
      unique: f.unique,
      index: f.index,
      foreignKey: f.foreignKey,
      choices: f.choices,
    };
  }
  return result;
}

/**
 * One relationship, serialized. The entity map and the edge list both go
 * through this — they used to carry separate field-by-field copies, and the
 * edge copy silently dropped `role` (#698).
 */
function serializeRelationship(r: ParsedRelationship): SerializedRelationship {
  return {
    name: r.name,
    type: r.type,
    target: r.target,
    foreignKey: r.foreignKey,
    inverse: r.inverse,
    through: r.through,
    resolved: r.resolved,
    role: r.role,
    onDelete: r.onDelete,
    holdsKey: holdsKey(r),
    owns: ownsTarget(r),
    ...(r.crossTenant ? { crossTenant: r.crossTenant } : {}),
  };
}

function serializeRelationships(entity: ParsedEntity): Record<string, SerializedRelationship> {
  const result: Record<string, SerializedRelationship> = {};
  for (const [key, r] of entity.relationships) {
    result[key] = serializeRelationship(r);
  }
  return result;
}

/**
 * Convert a DomainGraph (with Maps) to a plain JSON-serializable object. `tenancyColumn` is the project's resolved
 * `tenancy.column`, which decides a link's ends.
 */
export function serializeDomainGraph(graph: DomainGraph, options: { tenancyColumn: string }): SerializedDomainGraph {
  const entities: Record<string, SerializedEntity> = {};
  for (const [key, entity] of graph.entities) {
    const linkEnds = linkEndsOf(entity, options.tenancyColumn);
    entities[key] = {
      name: entity.name,
      plural: entity.plural,
      table: entity.table,
      pattern: entity.pattern,
      patterns: entity.patterns,
      patternConfig: entity.patternConfig,
      fields: serializeFields(entity.fields),
      relationships: serializeRelationships(entity),
      behaviors: entity.behaviors,
      ...(entity.inherits ? { inherits: { ...entity.inherits, relationId: inheritsRelationId(entity.name) } } : {}),
      ...(linkEnds ? { linkEnds } : {}),
      queries: entity.queries?.map((q) => ({
        by: q.by,
        unique: q.unique,
        order: q.order,
      })),
      sourcePath: entity.sourcePath,
    };
  }

  return {
    entities,
    edges: graph.edges.map((e) => ({
      from: e.from,
      to: e.to,
      relationship: serializeRelationship(e.relationship),
      cardinality: e.cardinality,
      bidirectional: e.bidirectional,
    })),
  };
}
