/** The measures of the platform, a button each, in the order they are taken. A measure that asks a
 *  model is a `ModelStep`, priced on the host's list before anything leaves; one that asks none is a
 *  plain step. Each returns the object its `[probe]` record carries, its fields named, and leaves no
 *  session and no key of its own behind. */
import type { Step } from "../steps";
import { catalogStep } from "./catalog";
import { contentLengthStep } from "./contentLength";
import { leaveStreamStep } from "./leaveStream";
import { maxTokensStep } from "./maxTokens";
import { overWindowStep } from "./overWindow";
import { quotaShapeStep } from "./quotaShape";
import { systemUnitStep } from "./systemUnit";
import { thinkingStep } from "./thinking";

export const measureSteps = (): Step[] => [
  catalogStep, thinkingStep, systemUnitStep, contentLengthStep, maxTokensStep, overWindowStep, quotaShapeStep, leaveStreamStep,
];
