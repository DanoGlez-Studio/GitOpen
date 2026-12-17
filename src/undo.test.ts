import { beforeEach, expect, it } from "vitest";
import { setLanguage } from "./i18n";
import { reflogAction, undoLabel } from "./undo";

beforeEach(() => setLanguage("es"));

const label = (kind: Parameters<typeof undoLabel>[0]["kind"], subject: string | null) => undoLabel({ id: 1, kind, subject, pushed: false });

it("names what will be undone", () => {
  expect(label("merge", "feature/a")).toBe("Deshacer merge de feature/a");
  expect(label("pull", null)).toBe("Deshacer pull");
  expect(label("discard", "src/a b.ts")).toBe("Deshacer descarte de a b.ts");
  expect(label("discard", "12")).toBe("Deshacer descarte de 12 archivos");
});

it.each([
  ["commit (initial)", "Primer commit"],
  ["commit (amend)", "Corrección"],
  ["rebase (finish)", "Rebase"],
  ["checkout", "Cambio"],
  ["pull --ff-only", "Pull"],
  ["", "Otro"],
  ["filter-branch", "filter-branch"],
])("reads %s in the reflog", (action, name) => expect(reflogAction({ action })).toBe(name));

it("says it in English too", () => {
  setLanguage("en");
  expect(label("merge", "feature/a")).toBe("Undo merge of feature/a");
  expect(label("discard", "12")).toBe("Undo discarding 12 files");
  expect(reflogAction({ action: "commit (initial)" })).toBe("Initial commit");
  expect(reflogAction({ action: "" })).toBe("Other");
});
