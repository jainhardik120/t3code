import { describe, expect, it } from "@effect/vitest";
import { Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { makeBackgroundQuietRegistry } from "./background-quiet-registry";

function setup() {
  let quiet = false;
  const registry = AtomRegistry.make();
  const ui = makeBackgroundQuietRegistry(registry, () => quiet);
  const atom = Atom.make(0).pipe(Atom.keepAlive);
  return { registry, ui, atom, setQuiet: (next: boolean) => (quiet = next) };
}

describe("makeBackgroundQuietRegistry", () => {
  it("tells a view once, on return, about changes made off screen", () => {
    const { registry, ui, atom, setQuiet } = setup();
    const seen: number[] = [];
    ui.registry.subscribe(atom, () => void seen.push(ui.registry.get(atom)));
    registry.set(atom, 1);
    setQuiet(true);
    registry.set(atom, 2);
    registry.set(atom, 3);
    expect(seen).toEqual([1]);
    setQuiet(false);
    ui.flush();
    expect(seen).toEqual([1, 3]);
  });

  it("still delivers values to subscribers that are not views", () => {
    const { registry, ui, atom, setQuiet } = setup();
    const seen: number[] = [];
    ui.registry.subscribe(atom, (value) => void seen.push(value));
    setQuiet(true);
    registry.set(atom, 1);
    expect(seen).toEqual([1]);
  });

  it("forgets a view that unmounted off screen", () => {
    const { registry, ui, atom, setQuiet } = setup();
    const onChange = vi.fn(() => {});
    const unsubscribe = ui.registry.subscribe(atom, onChange);
    setQuiet(true);
    registry.set(atom, 1);
    unsubscribe();
    ui.flush();
    expect(onChange).not.toHaveBeenCalled();
  });
});
