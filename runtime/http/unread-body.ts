/**
 * Whether an answer goes out while its request still sends a body. Nobody reads the rest of one that was refused (over the limit, or
 * of a feed that doesn't exist), and on Node the next request on that connection waits behind it until both are cut off. A proxy that
 * keeps its connections sends somebody else's there. So such an answer closes the connection. Reading the rest away instead would let a
 * caller send as much as they like.
 */
import type { IncomingMessage } from 'node:http';

/** `request` is Node's own. HTTP/2 has no `connection` header, and there each request has a stream of its own. */
export function leavesBodyUnread({ complete, headers, httpVersionMajor }: Pick<IncomingMessage, 'complete' | 'headers' | 'httpVersionMajor'>): boolean {
  // Asked first: under Bun a request without a body is never `complete`.
  const hasBody = headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) > 0;
  return hasBody && !complete && httpVersionMajor < 2;
}
