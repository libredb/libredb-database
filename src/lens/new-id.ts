/**
 * lens/new-id.ts: ids for `add()`, which sort in the order in which they were made.
 *
 * An id is a number of 128 bits, laid out as in a ULID: the time in milliseconds in
 * front, 80 random bits behind it. It is written with the 26 digits 0-9 and a-v, whose
 * order as text is the order of the numbers.
 */

/** The last number handed out. */
let last = 0n;

/**
 * A new id, larger than every one before it in this process: also within one
 * millisecond, and also when the clock was set back. Then it counts on from the last one.
 *
 * It is hard to hit by accident, not hard to guess: no secret.
 */
export function newId(): string {
  let fresh = BigInt(Date.now());
  // getRandomValues and not randomUUID, which a page has only in a secure context.
  for (const byte of crypto.getRandomValues(new Uint8Array(10))) fresh = (fresh << 8n) | BigInt(byte);
  last = fresh > last ? fresh : last + 1n;
  return last.toString(32).padStart(26, "0");
}
