import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// /reload invalidates the forwarding entry's directory, not the external modules it imports.
// Resolve only this extension's own files; leave OMP, other plugins and the shared SDK alone.
export default function loadMergeExtension(pi: ExtensionAPI) {
	for (const file of ["./index.ts", "./store.ts", "./judge.ts", "./members.ts", "./v3-engine.ts", "./pre-review.ts", "./team-pre-review.ts"]) {
		delete require.cache[require.resolve(file)];
	}
	const { default: activate } = require("./index.ts") as typeof import("./index");
	return activate(pi);
}
