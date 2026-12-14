import {
  BaseCliHarnessAdapter,
  type AdapterOptions,
  type HarnessCapabilities,
  type PhaseRequest,
} from "./types.js";

/**
 * HarnessAdapter implementation for the headless Codex CLI.
 */
export class CodexAdapter extends BaseCliHarnessAdapter {
  readonly id = "codex";
  readonly capabilities: HarnessCapabilities = {
    supportsSubagents: false,
    supportsNativeSkills: true,
    supportsHeadlessCli: true,
  };
  protected readonly defaultCliBin = "codex";

  constructor(options: AdapterOptions = {}) {
    super(options);
  }

  protected buildCliArgs(req: PhaseRequest, prompt: string): string[] {
    const sandboxMode =
      req.allowedToolsProfile === "read_only"
        ? "read-only"
        : "workspace-write";
    const args = ["exec", "--sandbox", sandboxMode];
    if (req.freshContext) {
      args.push("--fresh");
    }
    args.push(prompt);
    return args;
  }
}
