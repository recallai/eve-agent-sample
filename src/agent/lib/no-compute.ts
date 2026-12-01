import type { SandboxSession } from "eve/sandbox";
import { defineSandboxProvider, type SandboxProviderDefinition } from "eve/sandbox/provider";

export function denyCompute(): never {
  throw new Error("Compute is disabled for the meeting agent. Use the explicit company API tools.");
}

/**
 * Eve prepares an environment during every build, even with defaultTools=false.
 * Its supported custom-provider API lets us prepare an inert artifact and fail
 * closed if any later code attempts to open a shell or filesystem workspace.
 */
export const noComputeDefinition: SandboxProviderDefinition<
  Record<string, never>,
  Record<string, never>,
  { disabled: true },
  Record<string, never>,
  SandboxSession
> = {
  name: "meeting-no-compute",
  environment() {
    return {
      async prepare() {
        return { disabled: true as const };
      },
      async start() {
        return denyCompute();
      },
      async resume() {
        return denyCompute();
      },
    };
  },
};

export const noCompute = defineSandboxProvider(noComputeDefinition);
