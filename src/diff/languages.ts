const EXTENSIONS: Record<string, string> = {
  typescript: "ts mts cts",
  tsx: "tsx",
  javascript: "js mjs cjs",
  jsx: "jsx",
  json: "json map webmanifest geojson",
  jsonc: "jsonc code-workspace",
  json5: "json5",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html htm xhtml",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  markdown: "md markdown",
  mdx: "mdx",
  yaml: "yml yaml",
  toml: "toml",
  rust: "rs",
  go: "go",
  python: "py pyi pyw",
  java: "java",
  kotlin: "kt kts",
  swift: "swift",
  c: "c h",
  cpp: "cpp cc cxx hpp hh hxx ino",
  csharp: "cs csx",
  fsharp: "fs fsi fsx",
  "objective-c": "m",
  php: "php phtml",
  ruby: "rb rake gemspec podspec ru",
  shellscript: "sh bash zsh ksh",
  powershell: "ps1 psm1 psd1",
  bat: "bat cmd",
  sql: "sql",
  docker: "dockerfile",
  make: "mk mak",
  cmake: "cmake",
  xml: "xml svg xsd xsl xslt plist csproj fsproj vbproj props targets resx xaml storyboard xib",
  lua: "lua",
  dart: "dart",
  elixir: "ex exs",
  erlang: "erl hrl",
  scala: "scala sc sbt",
  groovy: "groovy gradle",
  clojure: "clj cljs cljc edn",
  r: "r",
  perl: "pl pm",
  haskell: "hs",
  zig: "zig zon",
  nix: "nix",
  graphql: "graphql gql",
  proto: "proto",
  terraform: "tf tfvars",
  ini: "ini cfg conf properties desktop",
  diff: "diff patch",
};

const FILE_NAMES: Record<string, string> = {
  docker: "dockerfile containerfile",
  make: "makefile gnumakefile",
  cmake: "cmakelists.txt",
  ruby: "gemfile rakefile podfile fastfile brewfile vagrantfile",
  groovy: "jenkinsfile",
  shellscript: ".bashrc .bash_profile .bash_aliases .profile .zshrc .zshenv .zprofile .envrc",
  dotenv: ".env",
  ini: ".gitconfig .gitmodules .editorconfig .npmrc",
  toml: "cargo.lock poetry.lock uv.lock pipfile",
  json: ".prettierrc composer.lock flake.lock pipfile.lock",
  jsonc: "tsconfig.json jsconfig.json .eslintrc .babelrc bun.lock",
  yaml: ".clang-format .clang-tidy",
};

const invert = (table: Record<string, string>) =>
  new Map(Object.entries(table).flatMap(([lang, names]) => names.split(" ").map((name) => [name, lang] as const)));

const byExtension = invert(EXTENSIONS);
const byName = invert(FILE_NAMES);

/** Every language `languageOf` can answer. */
export const LANGUAGES = [...new Set([...byExtension.values(), ...byName.values()])];

/** The language of a file by its name, or null when it has no colours. */
export function languageOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const known = byName.get(name);
  if (known) return known;
  // Variants: Dockerfile.dev, .env.example, tsconfig.build.json
  if (/^(docker|container)file\./.test(name)) return "docker";
  if (name.startsWith(".env.")) return "dotenv";
  if (/^tsconfig\..*\.json$/.test(name)) return "jsonc";
  const dot = name.lastIndexOf(".");
  return dot < 0 ? null : (byExtension.get(name.slice(dot + 1)) ?? null);
}
