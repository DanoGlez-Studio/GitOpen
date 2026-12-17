/** What git wrote on a stash, taken apart: "On main: message" or "WIP on main: abc1234 Last commit". */
export function stashName(message: string): { title: string; body: string; branch: string | null } {
  const [first, ...rest] = message.split("\n");
  const m = first.match(/^(On|WIP on) ([^:]+): (.*)$/);
  const body = rest.join("\n").trim();
  if (!m) return { title: first, body, branch: null };
  const [, how, branch, text] = m;
  return { title: how === "On" ? text : `WIP: ${text}`, body, branch: branch === "(no branch)" ? null : branch };
}
