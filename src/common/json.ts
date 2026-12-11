// Strict JSON for owner-controlled files: duplicate keys are errors and integers are kept apart from
// decimals (an integer literal becomes a bigint), which JSON.parse cannot do.

export class JsonError extends Error {}

export type JsonValue = null | boolean | number | bigint | string | JsonValue[] | { [key: string]: JsonValue };

export function parseStrictJson(text: string): JsonValue {
  let at = 0;
  const fail = (message: string): never => {
    const line = text.slice(0, at).split('\n').length;
    throw new JsonError(message + ' at line ' + line);
  };
  const space = () => {
    while (at < text.length && ' \t\n\r'.includes(text[at]!)) at++;
  };
  const value = (): JsonValue => {
    space();
    const c = text[at];
    if (c === '{') return object();
    if (c === '[') return array();
    if (c === '"') return string();
    if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) return number();
    for (const [word, result] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(word, at)) {
        at += word.length;
        return result;
      }
    }
    return fail(c === undefined ? 'Expecting value' : 'Expecting value, found ' + JSON.stringify(c));
  };
  const object = (): JsonValue => {
    const result: { [key: string]: JsonValue } = Object.create(null);
    at++;
    space();
    if (text[at] === '}') {
      at++;
      return result;
    }
    for (;;) {
      space();
      if (text[at] !== '"') fail('Expecting property name enclosed in double quotes');
      const key = string();
      if (Object.prototype.hasOwnProperty.call(result, key)) {
        throw new JsonError('repeats the key ' + JSON.stringify(key));
      }
      space();
      if (text[at] !== ':') fail("Expecting ':' delimiter");
      at++;
      result[key] = value();
      space();
      if (text[at] === ',') {
        at++;
        continue;
      }
      if (text[at] === '}') {
        at++;
        return result;
      }
      fail("Expecting ',' delimiter");
    }
  };
  const array = (): JsonValue => {
    const result: JsonValue[] = [];
    at++;
    space();
    if (text[at] === ']') {
      at++;
      return result;
    }
    for (;;) {
      result.push(value());
      space();
      if (text[at] === ',') {
        at++;
        continue;
      }
      if (text[at] === ']') {
        at++;
        return result;
      }
      fail("Expecting ',' delimiter");
    }
  };
  const string = (): string => {
    const match = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(text.slice(at));
    if (!match) return fail('Invalid string');
    at += match[0].length;
    return JSON.parse(match[0]) as string;
  };
  const number = (): number | bigint => {
    const match = /^-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(at));
    if (!match) return fail('Invalid number');
    at += match[0].length;
    if (match[1] === undefined && match[2] === undefined) return BigInt(match[0]);
    const parsed = Number(match[0]);
    if (!Number.isFinite(parsed)) fail('Numbers must be finite');
    return parsed;
  };
  const result = value();
  space();
  if (at !== text.length) fail('Extra data');
  return result;
}

export function isObject(value: unknown): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
