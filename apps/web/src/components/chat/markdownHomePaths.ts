import { tildifyHomePaths } from "@t3tools/shared/path";
import type { PluggableList } from "unified";

type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
};

// Code is rewritten where it renders, so copy and run actions keep the real paths.
function rehypeHomePaths(homes: ReadonlyArray<string>) {
  const visit = (node: HastNode): void => {
    if (node.tagName === "pre" || node.tagName === "code") return;
    if (node.type === "text" && node.value) node.value = tildifyHomePaths(node.value, homes);
    node.children?.forEach(visit);
  };
  return visit;
}

const EMPTY: PluggableList = [];
const pluginsByHomes = new Map<string, PluggableList>();

/** One stable list per set of homes, so messages keep sharing a renderer and its cache. */
export function homePathRehypePlugins(homes: string): PluggableList {
  if (homes === "") return EMPTY;
  let plugins = pluginsByHomes.get(homes);
  if (plugins === undefined) {
    plugins = [[rehypeHomePaths, homes.split("\n")]];
    pluginsByHomes.set(homes, plugins);
  }
  return plugins;
}
