import { useAtomValue } from "@effect/atom-react";
import { tildifyHomePaths } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";

import { environmentSummaries } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useClientSettings } from "./useSettings";

// One string, so config pushes that keep the same homes do not re-render readers.
const homeDirectoriesAtom = Atom.make((get) =>
  [
    ...new Set(
      get(environmentSummaries.environmentIdsAtom).flatMap((environmentId) => {
        const home = get(serverEnvironment.configValueAtom(environmentId))?.homeDirectory;
        return home === undefined ? [] : [home];
      }),
    ),
  ]
    .toSorted()
    .join("\n"),
).pipe(Atom.withLabel("home-directories"));

export type HomePathDisplay = (text: string) => string;

const showAsIs: HomePathDisplay = (text) => text;

/** The home directories to show as `~`, one per line, or "" when the user turned that off. */
export function useHiddenHomeDirectories(): string {
  const enabled = useClientSettings((settings) => settings.hideHomeDirectory);
  const homes = useAtomValue(homeDirectoriesAtom);
  return enabled ? homes : "";
}

/** Shows every known server's home directory as `~`, unless the user turned that off. */
export function useHomePathDisplay(): HomePathDisplay {
  const homes = useHiddenHomeDirectories();
  if (homes === "") return showAsIs;
  const list = homes.split("\n");
  return (text) => tildifyHomePaths(text, list);
}
