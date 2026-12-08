import type { Module } from "../model.js";

export const scorecardModule: Module = {
  id: "scorecard",
  enabled: (config) => config.modules.scorecard,
  outputs: (ctx) => ctx.platform.scorecard(ctx),
};
