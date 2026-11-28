import { checkImage } from "../imageCheck";
import type { Prepared } from "../media";

/** For the tests under node, which have no canvas: the same checks as the real `prepare`, then a
 *  made-up image of about 1 Ko, named by nothing, as the real one. */
export async function fakePrepare(file: File, kind: "avatar" | "backdrop"): Promise<Prepared> {
  checkImage(file);
  const value = { type: "image/webp", data: "A".repeat(1000) };
  return kind === "avatar" ? { value, thumb: "data:image/webp;base64,AAAA" } : { value };
}
