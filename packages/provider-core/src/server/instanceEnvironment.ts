import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vendorCliInstallDirectories } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/**
 * Appends the vendor CLI install folders after PATH's own entries, so a CLI T3 Code just installed
 * resolves by name without a restart and never shadows the user's copy. A PATH-less env stays so.
 * Only for envs that run those CLIs. `installEnv` locates the folders when `env` is an overlay.
 */
export const withVendorCliInstallPath = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  installEnv: NodeJS.ProcessEnv = env,
) {
  const key = "PATH" in env ? "PATH" : undefined;
  const current = key === undefined ? undefined : env[key];
  if (key === undefined || current === undefined) return env;
  const delimiter = ":";
  const normalize = (entry: string) => entry.replace(/[\\/]+$/u, "");
  const present = new Set(current.split(delimiter).map(normalize));
  const missing = vendorCliInstallDirectories({
    home: yield* HostProcess.HomeDirectory,
    env: installEnv,
  }).filter((directory) => !present.has(normalize(directory)));
  if (missing.length === 0) return env;
  return { ...env, [key]: [current, ...missing].join(delimiter) };
});

// Keeps hostEnv live for async Desktop shell updates (PATH, SSH_AUTH_SOCK, providerHostEnvironment
// getters) while masking inherited ELECTRON_RUN_AS_NODE to undefined for both extendEnv modes.
function withoutInheritedRunAsNode(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.ELECTRON_RUN_AS_NODE === undefined) return env;
  const descriptor = Reflect.getOwnPropertyDescriptor(env, "ELECTRON_RUN_AS_NODE");
  if (!Object.isExtensible(env) || (descriptor !== undefined && !descriptor.configurable)) {
    return { ...env, ELECTRON_RUN_AS_NODE: undefined };
  }
  return new Proxy(env, {
    get(target, prop) {
      if (prop === "ELECTRON_RUN_AS_NODE") return undefined;
      return Reflect.get(target, prop, target);
    },
    has(target, prop) {
      if (prop === "ELECTRON_RUN_AS_NODE") {
        return Object.isExtensible(target) || Reflect.has(target, prop);
      }
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      if (!Object.isExtensible(target) || keys.includes("ELECTRON_RUN_AS_NODE")) return keys;
      return [...keys, "ELECTRON_RUN_AS_NODE"];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "ELECTRON_RUN_AS_NODE") {
        const current = Reflect.getOwnPropertyDescriptor(target, prop);
        if (current !== undefined && !current.configurable) return current;
        if (current === undefined && !Object.isExtensible(target)) return undefined;
        return { value: undefined, writable: true, enumerable: true, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  // Commands the agent runs inherit this env: AppImage libraries would shadow the system's, and
  // Electron's run-as-Node flag would make GUI apps launched by agents exit in Node mode.
  const stripped = stripAppImageRuntimeEnv(baseEnv);
  let hostEnv: NodeJS.ProcessEnv;
  if (stripped.ELECTRON_RUN_AS_NODE === undefined) {
    hostEnv = stripped;
  } else if (stripped !== baseEnv) {
    stripped.ELECTRON_RUN_AS_NODE = undefined;
    hostEnv = stripped;
  } else {
    hostEnv = withoutInheritedRunAsNode(stripped);
  }
  if (!environment || environment.length === 0) {
    return hostEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const next: NodeJS.ProcessEnv = { ...hostEnv };
  for (const variable of environment) {
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    const name = variable.name;
    if (typeof variable.value !== "string") {
      if (name === "ELECTRON_RUN_AS_NODE") next[name] = undefined;
      else delete next[name];
    } else next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});

export const RESOURCE_ROLE_ENV = "T3CODE_RESOURCE_ROLE";
export const RESOURCE_OWNER_ENV = "T3CODE_RESOURCE_OWNER";

// Encode whitespace so the value is also unambiguous in macOS ps environment output.
export const resourceOwner = (stateDir: string): string => encodeURIComponent(stateDir);
