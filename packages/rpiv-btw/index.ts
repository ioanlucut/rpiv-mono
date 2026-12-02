/**
 * @juicesharp/rpiv-btw — Pi extension entry point.
 *
 * Registers /btw command. No tool, no model picker, no disk
 * persistence. History lives in process-scoped globalThis state — survives
 * /new, /fork, /reload, /resume; lost on Pi process exit.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerBtwCommand } from "./btw.ts";

export default function (pi: ExtensionAPI): void {
	registerBtwCommand(pi);
}
