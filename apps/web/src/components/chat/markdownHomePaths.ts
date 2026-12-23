import type { Nodes } from "hast";
import { tildifyHomePaths } from "@t3tools/shared/path";

/** Shows `homes`, one per line, as `~` in a tree's prose. "" hides none. */
export function homePathTransform(homes: string): ((tree: Nodes) => void) | undefined {
  if (homes === "") return undefined;
  const list = homes.split("\n");
  // Code is rewritten where it renders, so copy and run actions keep the real paths.
  const visit = (node: Nodes): void => {
    if (node.type === "element" && (node.tagName === "pre" || node.tagName === "code")) return;
    if (node.type === "text") node.value = tildifyHomePaths(node.value, list);
    if ("children" in node) node.children.forEach(visit);
  };
  return visit;
}
