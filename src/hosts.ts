import type { Hosts } from "./forge";

/** Where the service chosen for each domain is kept (Settings › Service of your remotes). */
export const HOSTS: [key: string, initial: Hosts] = ["gitopen.hosts", {}];
