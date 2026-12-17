import { MS_PER_MINUTE } from "../../lib/units.ts";

const DEFAULT_TIMEOUT_MINUTES = 30;
export const DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MINUTES * MS_PER_MINUTE;
export const MAX_TIMER_MS = 2_147_483_647;
