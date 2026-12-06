import { describe, expect, it } from "vitest";
import { MockModelProvider } from "@self-evolving/core";
import { CatalogAppSchema } from "@self-evolving/vibe-os-shared";
import { CatalogGenerator } from "../src/catalog.js";

describe("CatalogGenerator", () => {
  it("parses and validates 3-7 CatalogApp items from model JSON output", async () => {
    const provider = new MockModelProvider([
      {
        content: JSON.stringify([
          {
            id: "cat-pilot",
            name: "Cat Pilot",
            icon: "🐱",
            description: "AI pair programmer tuned for feline keyboard walks.",
            category: "Developer Tools",
            initialPrompt: "Build a Cat Pilot IDE with purr-based autocomplete.",
          },
          {
            id: "whisker-lint",
            name: "Whisker Lint",
            icon: "🐾",
            description: "Catches stray paw-prints in TypeScript files.",
            category: "Developer Tools",
          },
          {
            id: "laser-debugger",
            name: "Laser Debugger",
            icon: "🔴",
            description: "Chases elusive runtime bugs across the viewport.",
            category: "Utilities",
          },
          {
            id: "nap-scheduler",
            name: "Nap Scheduler",
            icon: "😴",
            description: "Schedules sunbeam breaks between CI builds.",
          },
        ]),
      },
    ]);

    const generator = new CatalogGenerator({ provider });
    const apps = await generator.generate("copilot ultimate for cats");

    expect(apps.length).toBeGreaterThanOrEqual(3);
    expect(apps.length).toBeLessThanOrEqual(7);
    expect(apps[0]?.name).toBe("Cat Pilot");
    for (const app of apps) {
      expect(() => CatalogAppSchema.parse(app)).not.toThrow();
    }
    provider.assertAllConsumed();
  });

  it("clamps model responses with more than 7 apps down to 7", async () => {
    const manyApps = Array.from({ length: 10 }, (_, i) => ({
      id: `app-${i + 1}`,
      name: `App ${i + 1}`,
      icon: "✨",
      description: `Description for app ${i + 1}`,
    }));
    const provider = new MockModelProvider([
      { content: "```json\n" + JSON.stringify(manyApps) + "\n```" },
    ]);

    const generator = new CatalogGenerator({ provider });
    const apps = await generator.generate("productivity suite");

    expect(apps).toHaveLength(7);
    expect(apps[0]?.id).toBe("app-1");
    expect(apps[6]?.id).toBe("app-7");
  });

  it("falls back deterministically with Cat Pilot for the classic demo query on malformed output", async () => {
    const provider = new MockModelProvider([
      { content: "Sorry, I cannot output JSON right now." },
    ]);

    const generator = new CatalogGenerator({ provider });
    const apps = await generator.generate("copilot ultimate for cats");

    expect(apps.length).toBeGreaterThanOrEqual(3);
    expect(apps.length).toBeLessThanOrEqual(7);
    expect(apps.some((a) => a.name === "Cat Pilot")).toBe(true);
    for (const app of apps) {
      expect(() => CatalogAppSchema.parse(app)).not.toThrow();
    }
  });

  it("pads to at least 3 valid apps when model returns fewer than 3 or throws", async () => {
    const provider = new MockModelProvider([
      {
        content: JSON.stringify([
          { id: "only-one", name: "Only One", icon: "🚀", description: "Single valid app." },
          { id: "", name: "", icon: "", description: "" }, // invalid
        ]),
      },
      { error: new Error("Provider offline") },
    ]);

    const generator = new CatalogGenerator({ provider });

    const padded = await generator.generate("retro synthwave studio");
    expect(padded.length).toBeGreaterThanOrEqual(3);
    expect(padded.length).toBeLessThanOrEqual(7);
    expect(padded[0]?.id).toBe("only-one");

    const fallback = await generator.generate("quantum spreadsheet");
    expect(fallback.length).toBeGreaterThanOrEqual(3);
    expect(fallback.length).toBeLessThanOrEqual(7);
    for (const app of fallback) {
      expect(() => CatalogAppSchema.parse(app)).not.toThrow();
    }
  });
});
