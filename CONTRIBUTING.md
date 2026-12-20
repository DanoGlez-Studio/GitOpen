# Contributing

Thank you for helping. You can write in English or Spanish.

- **Something doesn't work, or you have an idea:** [open an issue](https://github.com/DanoGlez-Studio/GitOpen/issues/new/choose). If you lost work, say so at the start.
- **A security problem:** report it [in private](SECURITY.md).
- **A translation:** see [below](#translations).

## Change the code

1. For anything bigger than a fix, open an issue first, so you don't work on something that can't go in.
2. Set up your computer as the [README](README.md#development) says.
3. Read [AGENTS.md](AGENTS.md): it says where each thing goes and the rules of the project, for people and for AI assistants alike. The main ones:
   - GitOpen must not lose anyone's work. What deletes something says what, and what can be undone, is.
   - What writes to a repository or uses the network runs the user's own `git`.
   - It has to work on macOS, Windows and Linux, in every language, with the keyboard and in both themes.
   - There is one visible button for each action in a view.
4. Add a test that fails without your change.
5. Run `scripts/check.sh`, and open a pull request against `main` that says what changes for the user and what you couldn't try.

Never put tokens, personal paths or private repositories in the code, the tests or the screenshots.

## Translations

The texts of the interface are in `src/i18n`: a folder for each language, with the same files, and the list of languages in `src/i18n/languages.ts`.

### Fix a translation

1. Find the text in `src/i18n/<language>/` and change it. The key is the same in every language, so you can compare it with `en`.
2. Leave what is between braces as it is, such as `{name}`: it is filled while running. You can move it within the sentence.
3. If the folder has a `glossary.md`, use its words, and change them there too if you think that one is wrong. The words for English and Spanish are in [AGENTS.md](AGENTS.md).
4. Run `pnpm test` and `pnpm build`. They tell if a text is missing, or if its variables or plurals are wrong.

Texts with a number have one form for each plural of the language, as `Intl.PluralRules` names them: `{ one, other }` in English, only `{ other }` in Chinese or Japanese, and `few` or `many` in others. A form that several numbers share has to say the number: in Brazilian Portuguese, `one` is for 0 and 1.

### Add a language

1. Copy `src/i18n/en` to a folder with the code of the language, such as `de`.
2. Add its line to `src/i18n/languages.ts`, with its name in the language itself and `ready: false`. Nobody is offered it until it is ready, so it can be translated little by little.
3. Start a `glossary.md` in the folder with Git's words. Follow [Git's own translation](https://github.com/git/git/tree/master/po) where there is one: those who use Git in that language already know its words.
4. Translate. To see it meanwhile, run the interface in a browser (see the [README](README.md#development)) and add `&lang=de` to the address.
5. Set `ready: true`. From then on the tests also fail for every text that is still the same as in English. If it should be (a name, or a word that is the same in both), add it to the list in `src/i18n/index.test.ts`.

Somebody other than who translated it should review it, in the app and not only in the files.

### Check that the texts fit

`&lang=pseudo` in the address shows false texts: 40% longer than in English, with accents and with Chinese and Japanese characters. Whatever is cut or has no brackets around it is wrong. Look at it in the smallest window too, 900 × 540. Builds don't include it.
