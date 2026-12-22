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
    // codex v0.177.3+ does not support --fresh; each `codex exec` runs as a fresh process.
    return ["exec", "--sandbox", sandboxMode, prompt];
  }
}
