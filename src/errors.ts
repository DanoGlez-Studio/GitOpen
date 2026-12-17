import { maybe } from "./i18n";

/** What a command of the Rust side answers when it fails (src-tauri/src/error.rs). */
export interface Failure {
  code: string;
  params?: Record<string, string>;
  detail?: string;
}

/**
 * A failed command. As text it is the explanation in the current language, a blank
 * line and git's own words, or only one of them: `splitError` takes them apart.
 */
export class CommandError extends Error {
  constructor(
    readonly code: string,
    readonly params: Record<string, string> = {},
    readonly detail: string | null = null,
  ) {
    super(code);
  }

  static from(e: unknown): CommandError {
    if (e instanceof CommandError) return e;
    if (typeof e === "object" && e !== null && "code" in e) {
      const { code, params, detail } = e as Failure;
      return new CommandError(code, params, detail ?? null);
    }
    return new CommandError("", {}, e instanceof Error ? e.message : String(e));
  }

  toString(): string {
    const note = this.code ? maybe(`errors.${this.code}`, this.params) : undefined;
    return [note, this.detail].filter(Boolean).join("\n\n") || this.code;
  }
}
