/** The key whose sentence an edition reads: `<key>@anna` when that edition has its own wording
 *  for it, the common key otherwise. The self-hosted edition never reads a variant. */
export function variantOf(key: string, edition: "http" | "anna", has: (key: string) => boolean): string {
  const own = `${key}@anna`;
  return edition === "anna" && has(own) ? own : key;
}
