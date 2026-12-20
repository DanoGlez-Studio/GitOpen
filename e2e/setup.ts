import { startServers } from "./servers";

/** Once for all the tests, which find it in the environment. */
export default async function setup() {
  const { url, home, stop } = await startServers();
  Object.assign(process.env, { GITOPEN_E2E_URL: url, GITOPEN_E2E_HOME: home });
  return stop;
}
