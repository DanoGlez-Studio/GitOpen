import { createHighlighterCore, HighlighterCore, LanguageInput } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import dark from "shiki/themes/github-dark-default.mjs";
import light from "shiki/themes/github-light-default.mjs";

/** A stretch of a line with one colour. The tokens of a line cover it whole, in order. */
export interface Token {
  start: number;
  end: number;
  light: string;
  dark: string;
}

// Written one by one so that each grammar becomes a file of its own, read only
// when a file needs it. The keys are the ones in languages.ts.
const GRAMMARS = new Map<string, LanguageInput>([
  ["astro", () => import("shiki/langs/astro.mjs")],
  ["bat", () => import("shiki/langs/bat.mjs")],
  ["c", () => import("shiki/langs/c.mjs")],
  ["clojure", () => import("shiki/langs/clojure.mjs")],
  ["cmake", () => import("shiki/langs/cmake.mjs")],
  ["cpp", () => import("shiki/langs/cpp.mjs")],
  ["csharp", () => import("shiki/langs/csharp.mjs")],
  ["css", () => import("shiki/langs/css.mjs")],
  ["dart", () => import("shiki/langs/dart.mjs")],
  ["diff", () => import("shiki/langs/diff.mjs")],
  ["docker", () => import("shiki/langs/docker.mjs")],
  ["dotenv", () => import("shiki/langs/dotenv.mjs")],
  ["elixir", () => import("shiki/langs/elixir.mjs")],
  ["erlang", () => import("shiki/langs/erlang.mjs")],
  ["fsharp", () => import("shiki/langs/fsharp.mjs")],
  ["go", () => import("shiki/langs/go.mjs")],
  ["graphql", () => import("shiki/langs/graphql.mjs")],
  ["groovy", () => import("shiki/langs/groovy.mjs")],
  ["haskell", () => import("shiki/langs/haskell.mjs")],
  ["html", () => import("shiki/langs/html.mjs")],
  ["ini", () => import("shiki/langs/ini.mjs")],
  ["java", () => import("shiki/langs/java.mjs")],
  ["javascript", () => import("shiki/langs/javascript.mjs")],
  ["json", () => import("shiki/langs/json.mjs")],
  ["json5", () => import("shiki/langs/json5.mjs")],
  ["jsonc", () => import("shiki/langs/jsonc.mjs")],
  ["jsx", () => import("shiki/langs/jsx.mjs")],
  ["kotlin", () => import("shiki/langs/kotlin.mjs")],
  ["less", () => import("shiki/langs/less.mjs")],
  ["lua", () => import("shiki/langs/lua.mjs")],
  ["make", () => import("shiki/langs/make.mjs")],
  ["markdown", () => import("shiki/langs/markdown.mjs")],
  ["mdx", () => import("shiki/langs/mdx.mjs")],
  ["nix", () => import("shiki/langs/nix.mjs")],
  ["objective-c", () => import("shiki/langs/objective-c.mjs")],
  ["perl", () => import("shiki/langs/perl.mjs")],
  ["php", () => import("shiki/langs/php.mjs")],
  ["powershell", () => import("shiki/langs/powershell.mjs")],
  ["proto", () => import("shiki/langs/proto.mjs")],
  ["python", () => import("shiki/langs/python.mjs")],
  ["r", () => import("shiki/langs/r.mjs")],
  ["ruby", () => import("shiki/langs/ruby.mjs")],
  ["rust", () => import("shiki/langs/rust.mjs")],
  ["scala", () => import("shiki/langs/scala.mjs")],
  ["scss", () => import("shiki/langs/scss.mjs")],
  ["shellscript", () => import("shiki/langs/shellscript.mjs")],
  ["sql", () => import("shiki/langs/sql.mjs")],
  ["svelte", () => import("shiki/langs/svelte.mjs")],
  ["swift", () => import("shiki/langs/swift.mjs")],
  ["terraform", () => import("shiki/langs/terraform.mjs")],
  ["toml", () => import("shiki/langs/toml.mjs")],
  ["tsx", () => import("shiki/langs/tsx.mjs")],
  ["typescript", () => import("shiki/langs/typescript.mjs")],
  ["vue", () => import("shiki/langs/vue.mjs")],
  ["xml", () => import("shiki/langs/xml.mjs")],
  ["yaml", () => import("shiki/langs/yaml.mjs")],
  ["zig", () => import("shiki/langs/zig.mjs")],
]);

const LIGHT_TEXT = light.colors!["editor.foreground"];
const DARK_TEXT = dark.colors!["editor.foreground"];

// The JavaScript engine, because the content security policy has no
// `wasm-unsafe-eval` for the default one.
let highlighter: Promise<HighlighterCore> | undefined;
const getHighlighter = () =>
  (highlighter ??= createHighlighterCore({
    themes: [light, dark],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  }));

/**
 * Colour a whole file, so that comments and strings of several lines come out
 * right. One entry per line of `text`, whose tokens don't include the line
 * ending. Null if the language is unknown; fails if its grammar can't be used.
 */
export async function colorize(text: string, lang: string): Promise<Token[][] | null> {
  const grammar = GRAMMARS.get(lang);
  if (!grammar) return null;
  const shiki = await getHighlighter();
  await shiki.loadLanguage(grammar);
  const lines = shiki.codeToTokensWithThemes(text, {
    lang,
    themes: { light: "github-light-default", dark: "github-dark-default" },
  });
  return lines.map((parts) => {
    const tokens: Token[] = [];
    let end = 0;
    for (const { content, variants } of parts) {
      const start = end;
      end += content.length;
      const color = { light: variants.light.color || LIGHT_TEXT, dark: variants.dark.color || DARK_TEXT };
      const last = tokens[tokens.length - 1];
      // Spaces show no colour, so they can join any neighbour: far fewer elements to draw.
      if (last && ((last.light === color.light && last.dark === color.dark) || !content.trim())) last.end = end;
      else tokens.push({ start, end, ...color });
    }
    return tokens;
  });
}
