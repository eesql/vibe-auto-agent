import {
  LarkCliError,
  runLarkCli,
  type ExecFn,
  type RunLarkCliOptions,
} from "./cli-runner.js";

export type RunCliFn = <T = unknown>(
  args: string[],
  opts: RunLarkCliOptions,
) => Promise<T>;

export interface AuthBrokerOptions {
  runCli?: RunCliFn;
  execFn?: ExecFn;
  cwd?: string;
  domain?: string;
}

export type CheckUserAuthResult =
  | { ready: true; refreshTokenIssued: boolean }
  | { ready: false; reason: string };

export interface StartSplitFlowAuthResult {
  deviceCode: string;
  verificationUri: string;
  qrPath: string;
}

interface AuthStatusUserIdentity {
  status?: string;
  available?: boolean;
  message?: string;
  tokenStatus?: string;
  scope?: string;
  refreshExpiresAt?: string;
}

interface AuthStatusResponse {
  identities?: {
    user?: AuthStatusUserIdentity;
  };
}

interface AuthLoginNoWaitResponse {
  device_code?: string;
  deviceCode?: string;
  verification_uri_complete?: string;
  verificationUriComplete?: string;
  verification_uri?: string;
  verificationUri?: string;
}

function resolveRunner(opts?: AuthBrokerOptions): RunCliFn {
  return opts?.runCli ?? runLarkCli;
}

function buildUserCliOpts(opts?: AuthBrokerOptions): RunLarkCliOptions {
  return {
    identity: "user",
    execFn: opts?.execFn,
    cwd: opts?.cwd,
  };
}

/**
 * Checks whether the user identity is authenticated in lark-cli (`auth status --json`)
 * without passing `--as`, verifying `identities.user.tokenStatus === "valid"` and
 * whether a refresh token (`refreshExpiresAt` + `offline_access` scope) was issued.
 */
export async function checkUserAuth(
  opts?: AuthBrokerOptions,
): Promise<CheckUserAuthResult> {
  const cli = resolveRunner(opts);
  let status: AuthStatusResponse;
  try {
    status = await cli<AuthStatusResponse>(
      ["auth", "status"],
      buildUserCliOpts(opts),
    );
  } catch (err) {
    const reason =
      err instanceof Error ? err.message : "Failed to query lark-cli auth status";
    return { ready: false, reason };
  }

  const user = status?.identities?.user;
  if (!user || typeof user !== "object") {
    return { ready: false, reason: "Missing identities.user in auth status" };
  }

  if (user.tokenStatus !== "valid" || user.available === false) {
    const reason =
      typeof user.message === "string" && user.message.trim().length > 0
        ? user.message
        : `User tokenStatus is ${user.tokenStatus ?? "unknown"}`;
    return { ready: false, reason };
  }

  const hasRefreshExpiresAt =
    typeof user.refreshExpiresAt === "string" &&
    user.refreshExpiresAt.trim().length > 0;
  const scopes =
    typeof user.scope === "string"
      ? user.scope.trim().split(/\s+/).filter(Boolean)
      : [];
  const hasOfflineAccess = scopes.includes("offline_access");

  return {
    ready: true,
    refreshTokenIssued: hasRefreshExpiresAt && hasOfflineAccess,
  };
}

/**
 * Turn 1 of Split-Flow user auth: starts `auth login --domain <domain> --no-wait`
 * and renders the verification QR image via `auth qrcode` (without `--json`).
 * Never completes `--device-code` in the same turn.
 */
export async function startSplitFlowAuth(
  outputQrPath: string,
  opts?: AuthBrokerOptions,
): Promise<StartSplitFlowAuthResult> {
  if (!outputQrPath || outputQrPath.trim().length === 0) {
    throw new Error("outputQrPath must be a non-empty path");
  }

  const cli = resolveRunner(opts);
  const cliOpts = buildUserCliOpts(opts);
  const domain = opts?.domain ?? "apps";

  const loginRes = await cli<AuthLoginNoWaitResponse>(
    ["auth", "login", "--domain", domain, "--no-wait"],
    cliOpts,
  );

  const deviceCode = loginRes?.device_code ?? loginRes?.deviceCode;
  const verificationUri =
    loginRes?.verification_uri_complete ??
    loginRes?.verificationUriComplete ??
    loginRes?.verification_uri ??
    loginRes?.verificationUri;

  if (!deviceCode || !verificationUri) {
    throw new Error(
      "lark-cli auth login --no-wait did not return device_code and verification_uri",
    );
  }

  await cli<string>(
    ["auth", "qrcode", verificationUri, "--output", outputQrPath],
    cliOpts,
  );

  return {
    deviceCode,
    verificationUri,
    qrPath: outputQrPath,
  };
}

/**
 * Turn 2 of Split-Flow user auth: completes login with `--device-code`
 * after the user has scanned the QR code in a separate turn.
 */
export async function completeSplitFlowAuth(
  deviceCode: string,
  opts?: AuthBrokerOptions,
): Promise<{ ok: boolean }> {
  if (!deviceCode || deviceCode.trim().length === 0) {
    throw new Error("deviceCode must be a non-empty string");
  }

  const cli = resolveRunner(opts);
  try {
    const res = await cli<Record<string, unknown>>(
      ["auth", "login", "--device-code", deviceCode],
      buildUserCliOpts(opts),
    );
    if (res && typeof res === "object" && "ok" in res) {
      return { ok: res.ok === true };
    }
    return { ok: true };
  } catch (err) {
    if (err instanceof LarkCliError) {
      return { ok: false };
    }
    throw err;
  }
}
