import fs from "node:fs";
import path from "node:path";
import { BoardError } from "./errors.js";
import { boardPaths } from "./store.js";

function markOf(root: string, nodeId: string): string {
  if (!/^n_[0-9a-z]+$/.test(nodeId)) throw new BoardError("which node?", 1);
  return path.join(boardPaths(root).dir, "stop", nodeId);
}

export function askStop(root: string, nodeId: string): void {
  const file = markOf(root, nodeId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
}
export const stopAsked = (root: string, nodeId: string): boolean => fs.existsSync(markOf(root, nodeId));
export const clearStop = (root: string, nodeId: string): void => fs.rmSync(markOf(root, nodeId), { force: true });
