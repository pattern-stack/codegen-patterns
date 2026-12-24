import type { Connection } from './connection.entity';

/**
 * The connection rows the store reads and writes, structurally: the members of the generated `ConnectionRepository` that
 * the adapters, the facade and the use cases call. `ConnectionsAuthModule` passes it under Nest, and the `connections`
 * system under pattern-stack (S-2). The generated `ConnectionService` doesn't fit: its writes are off (LAYER-3b).
 */
export interface ConnectionRows {
  findById(id: string): Promise<Connection | null>;
  findByUserIdAndProvider(userId: string, provider: string): Promise<Connection | null>;
  findByUserId(userId: string): Promise<Connection[]>;
  create(input: Partial<Connection>): Promise<Connection>;
  /** The updated row, or `null` for an id that is not there. */
  update(id: string, input: Partial<Connection>): Promise<Connection | null>;
}

/** Update a connection, or throw: it is gone, so what the caller is saving (a refreshed token) has nowhere to go. */
export async function updateConnection(rows: ConnectionRows, id: string, patch: Partial<Connection>): Promise<Connection> {
  const row = await rows.update(id, patch);
  if (row === null) throw new Error(`Connection ${id} not found`);
  return row;
}
