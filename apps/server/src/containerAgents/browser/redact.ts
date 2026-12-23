const MIN_SECRET_LENGTH = 3;

export type Redact = (text: string) => string;

/** Replaces secret values in anything the agent sees or that is written to disk. */
export function makeRedact(secrets: Readonly<Record<string, string>>): Redact {
  // Longest first, so a secret that contains another is not left half visible.
  const pairs = Object.entries(secrets)
    .filter(([, value]) => value.length >= MIN_SECRET_LENGTH)
    .toSorted(([, left], [, right]) => right.length - left.length);
  return (text) =>
    pairs.reduce((result, [name, value]) => result.replaceAll(value, `[secret:${name}]`), text);
}
