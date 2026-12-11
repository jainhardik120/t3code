import type { AtomRegistry } from "effect/reactivity";

/**
 * `registry` for React. While `isQuiet`, views are not told about changes, so data arriving off
 * screen does not render; `flush` then tells each one once. Other subscribers are unaffected.
 */
export function makeBackgroundQuietRegistry(
  registry: AtomRegistry.AtomRegistry,
  isQuiet: () => boolean,
) {
  const waiting = new Set<() => void>();
  const subscribe: AtomRegistry.AtomRegistry["subscribe"] = (...args) => {
    const [atom, listener] = args;
    // Atom hooks subscribe their store with no options and take no value; a command waiting for
    // its result reads the value, and must not wait for the app to return.
    if (args.length > 2 || listener.length > 0) return registry.subscribe(...args);
    const notify = listener as () => void;
    const unsubscribe = registry.subscribe(atom, () => {
      if (isQuiet()) waiting.add(notify);
      else notify();
    });
    return () => {
      waiting.delete(notify);
      unsubscribe();
    };
  };
  const bound = new Map<PropertyKey, unknown>([["subscribe", subscribe]]);
  const quiet = new Proxy(registry, {
    get(target, key) {
      if (bound.has(key)) return bound.get(key);
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const method: unknown = value.bind(target);
      bound.set(key, method);
      return method;
    },
  });
  const flush = () => {
    const listeners = [...waiting];
    waiting.clear();
    for (const listener of listeners) listener();
  };
  return { registry: quiet, flush };
}
