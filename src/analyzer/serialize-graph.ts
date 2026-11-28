/**
 * Serializes a DomainGraph to plain JSON (converts Maps to Records).
 *
 * Used by the CLI `codegen project graph` command to produce JSON
 * that the schema-graph-viewer can consume via its SchemaAdapter.
 */
import { holdsKey, ownsTarget, type RelationshipType } from '../schema/relationship-kinds';
import { inheritsRelationId } from '../schema/inheritance.js';
import type {
  DomainGraph,
  ParsedEntity,
  ParsedField,
  ParsedRelationship,
  ParsedRelationshipDefinition,
} from './types';

export interface SerializedDomainGraph {
  entities: Record<string, SerializedEntity>;
  relationshipDefinitions: Record<string, SerializedRelationshipDefinition>;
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
  /** The parsed `on_delete:` (ADR-021); `restrict` by default. Absent on a junction's synthesized edge. */
  onDelete?: 'restrict' | 'cascade' | 'set_null' | 'no_action';
  /**
   * The relationship-kinds table's facts (ADR-048 §2), so a reader of the payload never compares a type literal:
   * the foreign key is on this entity (`belongs_to`, `part_of`), and this entity is a part of the target (`part_of`).
   */
  holdsKey: boolean;
  owns: boolean;
}

export interface SerializedRelationshipDefinition {
  name: string;
  table: string;
  from: string;
  to: string;
  selfReferential: boolean;
  fromColumn: string;
  toColumn: string;
  types: Array<{ name: string; inverse?: string; bidirectional: boolean; directed: boolean }>;
  hasTypes: boolean;
  temporal: boolean;
  sourced: boolean;
  onDeleteFrom: string;
  onDeleteTo: string;
  uniqueOn: string[];
  fields: Record<string, SerializedField>;
  queries?: Array<{ by: string[]; unique?: boolean; order?: string }>;
  sourcePath: string;
}

export interface SerializedEdge {
  from: string;
  to: string;
  relationship: SerializedRelationship;
  cardinality: '1:1' | '1:N' | 'N:1' | 'N:M';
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
 * Convert a DomainGraph (with Maps) to a plain JSON-serializable object.
 */
export function serializeDomainGraph(graph: DomainGraph): SerializedDomainGraph {
  const entities: Record<string, SerializedEntity> = {};
  for (const [key, entity] of graph.entities) {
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
      queries: entity.queries?.map((q) => ({
        by: q.by,
        unique: q.unique,
        order: q.order,
      })),
      sourcePath: entity.sourcePath,
    };
  }

  const relationshipDefinitions: Record<string, SerializedRelationshipDefinition> = {};
  for (const [key, relDef] of graph.relationshipDefinitions) {
    relationshipDefinitions[key] = {
      name: relDef.name,
      table: relDef.table,
      from: relDef.from,
      to: relDef.to,
      selfReferential: relDef.selfReferential,
      fromColumn: relDef.fromColumn,
      toColumn: relDef.toColumn,
      types: relDef.types,
      hasTypes: relDef.hasTypes,
      temporal: relDef.temporal,
      sourced: relDef.sourced,
      onDeleteFrom: relDef.onDeleteFrom,
      onDeleteTo: relDef.onDeleteTo,
      uniqueOn: relDef.uniqueOn,
      fields: serializeFields(relDef.fields),
      queries: relDef.queries?.map((q) => ({
        by: q.by,
        unique: q.unique,
        order: q.order,
      })),
      sourcePath: relDef.sourcePath,
    };
  }

  return {
    entities,
    relationshipDefinitions,
    edges: graph.edges.map((e) => ({
      from: e.from,
      to: e.to,
      relationship: serializeRelationship(e.relationship),
      cardinality: e.cardinality,
      bidirectional: e.bidirectional,
    })),
  };
}
