import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import skillPalette from "./palette/palette.ts";
import skillUsage from "./usage/usage.ts";

type SkillsetFeature = {
  name: string;
  register: (pi: ExtensionAPI) => void;
};

const FEATURES: readonly SkillsetFeature[] = [
  { name: "palette", register: skillPalette },
  { name: "usage", register: skillUsage },
];

/** Registers features independently and returns visible startup diagnostics. */
function registerSkillsetFeatures(pi: ExtensionAPI): string[] {
  const errors: string[] = [];
  for (const feature of FEATURES) {
    try {
      feature.register(pi);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = `Skillset ${feature.name} registration failed: ${detail}`;
      errors.push(message);
      console.error(message);
    }
  }
  return errors;
}

/** Registers each skillset concern without letting one disable the others. */
export default function skillset(pi: ExtensionAPI): void {
  const errors = registerSkillsetFeatures(pi);
  if (errors.length === 0) {
    return;
  }

  pi.on("session_start", async (_event, ctx) => {
    for (const message of errors) {
      ctx.ui.notify(message, "error");
    }
  });
}
