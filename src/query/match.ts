/**
 * query/match.ts: what a predicate means. The one place that decides which
 * documents `find()`, `where()` and `join()` accept, and how two values compare.
 *
 * An edge, not the kernel (DESIGN.md section 5): pure functions over decoded JSON.
 * Three rules hold for all of them:
 *
 *   - Nothing is converted. A number is never equal to, before or after a string.
 *   - Every question has an answer for every value. A missing field is equal to
 *     nothing, in no list, and neither before nor after anything.
 *   - What cannot be asked is an error at the call, never "no rows".
 */
import { LibreDbError } from "../core.ts";
import type { Doc, JsonValue } from "../lens/document.ts";

/**
 * What a predicate can ask of a field besides being equal to a value. Several
 * operators on one field must all hold: `{ age: { $gte: 18, $lt: 65 } }`.
 */
export interface Operators {
  /** Deeply equal, like a bare value. The way to ask for a value that has a key
   * beginning with `$`: `{ ref: { $eq: { $id: "a" } } }`. */
  readonly $eq?: JsonValue;
  /** Everything `$eq` does not match, so also a document without the field. */
  readonly $ne?: JsonValue;
  /** After the operand: a larger number, a later text, or true where it is false.
   * A value of another type is neither before nor after it. */
  readonly $gt?: string | number | boolean;
  /** Equal to the operand or after it. */
  readonly $gte?: string | number | boolean;
  /** Before the operand. */
  readonly $lt?: string | number | boolean;
  /** Equal to the operand or before it. */
  readonly $lte?: string | number | boolean;
  /** Deeply equal to one of the listed values. An empty list matches nothing. */
  readonly $in?: readonly JsonValue[];
}

/**
 * What `find()` and `where()` take: a value or {@link Operators} for each field, all
 * of which must hold. A field is a top-level name or a path into nested objects,
 * `address.city` (see {@link valueAt}). An object whose keys begin with `$` is read as
 * operators, any other value as itself. A field whose own name begins with `$` takes
 * operators only, `{ $id: { $eq: "a" } }`: a bare `{ $or: [...] }` is a mistake.
 */
export type Predicate = { readonly [field: string]: JsonValue | Operators };

/** Whether `value` is an object with fields: no array, not null. */
export function isObject(value: JsonValue | undefined): value is Doc {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The value `path` names in `value`, or undefined where there is none.
 *
 * A field that is called exactly `path` comes first, because a dot is an ordinary
 * character in a JSON key and the columns of a join are called `users.id`. Only then
 * is a dot a step into a nested object, and the longest name that exists is taken for
 * the step, so `users.address.city` finds the city in the column `users.address`.
 * Only own fields count (`toString` is none), and an array is a value, not a step.
 */
export function valueAt(value: JsonValue | undefined, path: string): JsonValue | undefined {
  if (!isObject(value)) return undefined;
  if (Object.hasOwn(value, path)) return value[path];
  for (let dot = path.lastIndexOf("."); dot > 0; dot = path.lastIndexOf(".", dot - 1)) {
    const name = path.slice(0, dot);
    if (Object.hasOwn(value, name)) return valueAt(value[name], path.slice(dot + 1));
  }
  return undefined;
}

/** "[object Object]" for an object with fields, one of a class or of another window too,
 * and never for a list, a function, a Date, a RegExp, a Map or a Set. */
const tag = (value: unknown): string => Object.prototype.toString.call(value);

/**
 * Deep structural equality over {@link JsonValue}. This is what document
 * matching compares with, so it must be the JSON notion of "same value", not
 * reference identity and not `JSON.stringify` (which is sensitive to object key
 * order and so would call two equal objects unequal).
 *
 * - Primitives (string/number/boolean/null) compare by `===`, which is
 *   type-sensitive on purpose: `1` is not `"1"` and `true` is not `"true"`.
 * - Arrays are equal element-wise, in order (order is part of an array's value).
 * - Objects are equal when they have the same set of keys and every value is
 *   deeply equal; key *order* is irrelevant. A RegExp or a Map, from JavaScript, has
 *   no keys and is still not equal to `{}`.
 *
 * A missing field is undefined here, which equals nothing a predicate can hold.
 */
export function deepEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true; // same primitive, same reference, or both undefined
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (!isObject(a) || !isObject(b) || tag(a) !== tag(b)) return false; // unequal primitives, or an array and an object
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
  );
}

/**
 * Negative when `a` comes before `b`, positive when after, 0 when equal, and NaN when
 * neither can be said, which makes every comparison with 0 false. Numbers, texts and
 * booleans have an order, each among themselves.
 *
 * Text is ordered by code point, which is the order of its UTF-8 bytes and so the
 * order the kernel keeps keys in. JavaScript's `<` compares UTF-16 units and puts
 * U+10000 before U+E000.
 */
export function compare(a: JsonValue | undefined, b: JsonValue | undefined): number {
  if (typeof a !== typeof b || typeof a === "object") return NaN;
  if (a === b) return typeof a === "undefined" ? NaN : 0; // also for two infinities, whose difference is none
  if (typeof a !== "string") return Number(a) - Number(b);
  // Up to the first difference both texts have the same units, so walking them unit by
  // unit meets the first pair of code points that differ. There is one, at the end of the
  // shorter text at the latest, because they are not equal.
  for (let i = 0; ; i++) {
    const order = (a.codePointAt(i) ?? -1) - ((b as string).codePointAt(i) ?? -1);
    if (order !== 0) return order;
  }
}

type Operator = (found: JsonValue | undefined, wanted: JsonValue) => boolean;

/** A Map, so that no inherited name is an operator. */
const OPERATORS = new Map<string, Operator>([
  ["$eq", deepEqual],
  ["$ne", (found, wanted) => !deepEqual(found, wanted)],
  ["$gt", (found, wanted) => compare(found, wanted) > 0],
  ["$gte", (found, wanted) => compare(found, wanted) >= 0],
  ["$lt", (found, wanted) => compare(found, wanted) < 0],
  ["$lte", (found, wanted) => compare(found, wanted) <= 0],
  ["$in", (found, wanted) => (wanted as JsonValue[]).some((one) => deepEqual(found, one))],
]);

/** One thing a predicate asks: whether an operator holds between what a document has in a
 * field and an operand. */
type Question = readonly [field: string, operand: JsonValue, holds: Operator];

/** A predicate that was read and checked, once. */
interface Matcher {
  /** The test that a scan applies to each document. */
  readonly accepts: (document: Doc) => boolean;
  /** The only question of the predicate, when it is whether a field is equal to a value.
   * That is the one an index can answer. */
  readonly equality: Question | undefined;
}

/**
 * Check `predicate` and turn it into what a lens asks its documents.
 *
 * It happens at the call of `find()` or `where()`, not at the first row, so a mistake
 * surfaces even against an empty collection. What the test compares with is a copy:
 * a caller who changes the predicate afterwards does not change a lazy result. Nobody
 * reads the predicate a second time, because it could say something else by then.
 */
export function matcher(predicate: Predicate): Matcher {
  const refuse = (message: string): never => {
    throw new LibreDbError("INVALID_ARGUMENT", message);
  };
  // A function has no fields, and neither does a number: that would ask for every document.
  if (tag(predicate) !== "[object Object]") return refuse("a predicate is an object of fields");
  // One for each operator of each field, and a bare value is short for $eq.
  const questions = Object.entries(predicate).flatMap(([field, value]) => {
    // A value is what JSON makes of it, because no document can hold anything else.
    // NaN would never match, a Date, a RegExp or a Map would match {}, and undefined,
    // without this check, every document that lacks the field.
    const text = JSON.stringify(value) as string | undefined;
    const wanted = text === undefined ? undefined : (JSON.parse(text) as JsonValue);
    if (wanted === undefined || !deepEqual(wanted, value as JsonValue)) {
      return refuse(
        `predicate field ${JSON.stringify(field)} holds a value that JSON cannot (undefined, NaN, a Date, a RegExp). ` +
          `Dates are stored as text: use toISOString(). To not filter by the field, omit it.`,
      );
    }
    const isBare = !isObject(wanted) || !Object.keys(wanted).some((key) => key.startsWith("$"));
    // { $or: [...] } or { $gt: 5 }: no document has such a field, so the answer would be "no rows".
    if (isBare && field.startsWith("$")) {
      return refuse(`${field} stands where a field is named; if a field is called that, ask for it with $eq`);
    }
    return Object.entries(isBare ? { $eq: wanted } : wanted).map(([name, operand]): Question => {
      const holds = OPERATORS.get(name);
      const where = `${name} in predicate field ${JSON.stringify(field)}`;
      if (holds === undefined) return refuse(`unknown operator ${where}; a value with such a key goes into $eq`);
      if (name === "$in" && !Array.isArray(operand)) return refuse(`${where} needs an array`);
      if (/^\$[gl]/.test(name) && compare(operand, operand) !== 0) {
        return refuse(`${where} needs a string, a number or a boolean`);
      }
      return [field, operand, holds];
    });
  });
  const [first, ...more] = questions;
  return {
    accepts: (document) => questions.every(([field, operand, holds]) => holds(valueAt(document, field), operand)),
    equality: more.length === 0 && first?.[2] === deepEqual ? first : undefined,
  };
}
