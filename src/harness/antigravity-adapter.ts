import {
  BaseCliHarnessAdapter,
  type AdapterOptions,
  type HarnessCapabilities,
  type PhaseRequest,
} from "./types.js";

/**
 * HarnessAdapter implementation for the Antigravity CLI.
 */
export class AntigravityAdapter extends BaseCliHarnessAdapter {
  readonly id = "antigravity";
  readonly capabilities: HarnessCapabilities = {
    supportsSubagents: true,
    supportsNativeSkills: true,
    supportsHeadlessCli: true,
  };
  protected readonly defaultCliBin = "agy";

  constructor(options: AdapterOptions = {}) {
    super(options);
  }

  protected buildCliArgs(req: PhaseRequest, prompt: string): string[] {
    const args = ["run", "--headless", "--profile", req.allowedToolsProfile];
    if (req.freshContext) {
      args.push("--fresh-context");
    }
    args.push("--prompt", prompt);
    return args;
  }
}
