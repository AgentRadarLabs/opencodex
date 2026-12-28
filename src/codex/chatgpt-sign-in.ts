import type { OcxConfig } from "../types";
import { isSelectableCodexPoolAccount } from "./account-id";
import { getMainAccountToken } from "./main-account";

/** Whether there is a ChatGPT sign-in at all, usable right now or not (cooling, expired, draining). Reads the config and the login file only. */
export function hasChatGptSignIn(config: Pick<OcxConfig, "codexAccounts">): boolean {
  return (config.codexAccounts ?? []).some(isSelectableCodexPoolAccount) || getMainAccountToken() !== null;
}
