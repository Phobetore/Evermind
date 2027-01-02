/** The measures of the platform, a button each, in the order they are taken. A measure that asks a
 *  model is a `ModelStep`, priced on the host's list before anything leaves; one that asks none is a
 *  plain step. Each returns the object its `[probe]` record carries, its fields named, and leaves no
 *  session and no key of its own behind. */
import type { Step } from "../steps";
import { beatsStep } from "./beats";
import { cacheShareStep } from "./cacheShare";
import { catalogStep } from "./catalog";
import { contentLengthStep } from "./contentLength";
import { firstWordStep } from "./firstWord";
import { leaveStreamStep } from "./leaveStream";
import { maxTokensStep } from "./maxTokens";
import { offlineWriteStep } from "./offlineWrite";
import { overWindowStep } from "./overWindow";
import { quotaShapeStep } from "./quotaShape";
import { rawFramesStep } from "./rawFrames";
import { sendAtStep } from "./sendAt";
import { sessionWatchStep, stopWatchStep } from "./sessionWatch";
import { storageStep } from "./storage";
import { systemUnitStep } from "./systemUnit";
import { thinkingStep } from "./thinking";
import { timingsStep } from "./timings";
import { turnReadoutStep } from "./turnReadout";
import { usageVsEstimateStep } from "./usageVsEstimate";

export const measureSteps = (): Step[] => [
  catalogStep, rawFramesStep, thinkingStep, firstWordStep, systemUnitStep, contentLengthStep, maxTokensStep, overWindowStep, quotaShapeStep, leaveStreamStep,
  turnReadoutStep, sessionWatchStep, stopWatchStep, sendAtStep, usageVsEstimateStep, cacheShareStep, storageStep, timingsStep, beatsStep,
  offlineWriteStep,
];
