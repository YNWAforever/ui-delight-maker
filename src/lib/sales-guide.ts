export const guideMoves = [
  "start",
  "refresh",
  "select",
  "skip",
  "more",
  "back",
  "recheck",
  "advance",
] as const;

export type GuideMove = (typeof guideMoves)[number];
