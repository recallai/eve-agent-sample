import { defineSandbox } from "eve/sandbox";
import { noCompute } from "./lib/no-compute.ts";

// These tools run in the application runtime. No compute workspace is needed.
export const environment = noCompute.environment();
export default defineSandbox(() => environment.open());
