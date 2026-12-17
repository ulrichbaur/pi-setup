/** The value `text` encodes, or undefined when it is not JSON, which JSON never encodes. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
