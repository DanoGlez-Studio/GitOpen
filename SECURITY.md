# Security

## Supported versions

Only the [latest release](https://github.com/DanoGlez-Studio/GitOpen/releases/latest) gets fixes. GitOpen tells you when there is a new one.

## Report a vulnerability

Please don't open a public issue. Use [**Report a vulnerability**](https://github.com/DanoGlez-Studio/GitOpen/security/advisories/new), in the Security tab of this repository: only the maintainers can read it.

Say which version and system you use, what someone could do with it, and the steps or a repository to reproduce it. Leave out passwords, tokens and private code.

You will get an answer as soon as possible; this is a small project, so it may take a few days. Once there is a release with the fix, the report is published and you are credited, unless you prefer not to be.

## What matters most here

GitOpen opens repositories that others wrote, so these count as vulnerabilities:

- Opening, cloning or looking at a repository runs something, or reads or writes outside it.
- What others write (names of branches and files, messages, pull requests) becomes code, HTML or options of a command.
- A token, password or private file ends up in the interface, a log or another server.
- An update is installed without the right signature.

The hooks, filters and programs that **you** have set up in Git run as they do in the terminal: that is intended.
