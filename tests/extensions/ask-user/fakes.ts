import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

/** A theme that applies no styling, so tests can compare plain text. */
export const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

export function fakeTui(): TUI & { renders: number } {
  const tui = {
    renders: 0,
    requestRender() {
      tui.renders++;
    },
    terminal: { rows: 40, columns: 120 },
  };
  return tui as unknown as TUI & { renders: number };
}

export const KEYS = {
  up: "\u001B[A",
  down: "\u001B[B",
  right: "\u001B[C",
  left: "\u001B[D",
  enter: "\r",
  tab: "\t",
  shiftTab: "\u001B[Z",
  space: " ",
  escape: "\u001B",
  ctrlC: "\u0003",
};

export const QUESTIONS = [
  {
    header: "Storage",
    question: "Where should the cache live?",
    options: [
      {
        label: "Memory",
        description: "Lost on restart",
        recommended: true,
      },
      { label: "Disk", description: "Survives restarts" },
    ],
  },
  {
    header: "Scope",
    question: "Which commands should use it?",
    options: [{ label: "Build" }, { label: "Test" }, { label: "Lint" }],
  },
];
