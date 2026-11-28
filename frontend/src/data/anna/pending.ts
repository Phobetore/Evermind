import { DataError } from "../errors";

/** What this edition cannot do yet, said the same way everywhere. */
export const unavailable = async (): Promise<never> => {
  throw new DataError("Not in this build yet.", { kind: "unavailable" });
};
