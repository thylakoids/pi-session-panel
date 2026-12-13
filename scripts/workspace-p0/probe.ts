// Exercise the installed panel entry point, not a second copy of the layout or fork logic.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import workspace from "../../extension/index.ts";

export default function (pi: ExtensionAPI) {
  if (process.env.WORKSPACE_PROBE !== "1") return;
  workspace(pi);
  // The P0 pair fixture is not the production worker backend. Surface its events
  // in a test-only widget until the live agent feed replaces this observer.
  const cards = new Map<string, string>();
  pi.on("session_start", (_, ctx) => {
    pi.events.on("p0:worker", (event) => {
      const { name, phase, text } = event as { name: string; phase: string; text: string };
      cards.set(name, [name, phase, text].join(" "));
      ctx.ui.setWidget("probe", [...cards.values()]);
    });
  });
}
