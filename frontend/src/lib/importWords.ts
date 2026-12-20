/** What is said of an import that was refused, or that failed (docs/EXPORT-FORMAT.md, "What can go
 *  wrong"): which file it is about by the name the person knows it by, and where the problem is. */

import { DataError } from "@/data/errors";
import type { Translate } from "@/i18n/I18nProvider";
import { describeError } from "@/lib/errors";
import type { SentFile } from "@/lib/restore";
import { fileSize, isolated } from "@/lib/utils";

/** What of an export its person knows a damaged line by. A message, a fact or a summary is known by its
 *  conversation. */
const WHERE: Record<string, string> = {
  persona: "errors.import.inPersona",
  character: "errors.import.inCharacter",
  conversation: "errors.import.inConversation",
  message: "errors.import.inConversation",
  fact: "errors.import.inConversation",
  summary: "errors.import.inConversation",
};

/** `files`: those sent, in their order, [] when this page did not send them. */
export function importFailure(error: unknown, t: Translate, locale: string, files: readonly SentFile[]): string {
  const { kind, params = {}, id } = error instanceof DataError ? error : {};
  const file = typeof params.file === "number" ? files[params.file - 1] : undefined;
  if (file && kind === "import_not_evermind") {
    // A download that stopped at its very start leaves the right name with nothing under it.
    const stopped = file.size === 0 && /\.evermind$/i.test(file.name);
    return t(stopped ? "errors.import.emptyNamed" : "errors.import.notEvermindNamed", { name: isolated(file.name) });
  }
  if (file && kind === "import_mixed") return t("errors.import.mixedNamed", { name: isolated(file.name) });
  if (params.more && kind === "import_parts_missing") return t("errors.import.partsMissingMore", params);
  if (files.length === 1 && kind === "import_part_cut") return t("errors.import.fileCut");
  if (typeof params.to_free === "number" && kind === "import_no_room") {
    // Rounded up, as that much is the least: to a tenth of the unit it is told in.
    const tenth = params.to_free > 1_000_000_000 ? 100_000_000 : 100_000;
    return t("errors.import.noRoomSize", { size: fileSize(Math.ceil(params.to_free / tenth) * tenth, locale) });
  }
  if (id && kind === "import_running") return t("errors.import.running");
  if (kind === "import_damaged") {
    if (params.files) return t("errors.import.partTwice", params);
    const where = Object.hasOwn(WHERE, params.what ?? "") ? WHERE[params.what] : "";
    if (where && params.name) return `${t("errors.import.damaged")} ${t(where, { name: isolated(String(params.name)) })}`;
    if (where && params.character) {
      return `${t("errors.import.damaged")} ${t("errors.import.inConversationWith", { name: isolated(String(params.character)) })}`;
    }
  }
  return describeError(error, t, t("errors.import.failed"));
}
