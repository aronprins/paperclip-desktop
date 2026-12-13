// Only the --app-only build uses this entry point. Double-clicking it must
// never discover a production database via ~/.paperclip or a shell override.
import { app } from "electron";
import fs from "node:fs";
import path from "node:path";
import { requiresIsolatedData } from "./runtime-safety";

if (!requiresIsolatedData()) {
  const root = path.join(app.getPath("appData"), "Paperclip Local Test");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(root).isSymbolicLink()) throw new Error("Local test directory cannot be a symbolic link.");
  process.env.PAPERCLIP_DESKTOP_USER_DATA_DIR = root;
  process.env.PAPERCLIP_HOME = root;
  process.env.PAPERCLIP_DESKTOP_REQUIRE_ISOLATED_DATA = "1";
}
require("./main");
