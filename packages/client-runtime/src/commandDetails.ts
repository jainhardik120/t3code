import * as DateTime from "effect/DateTime";

const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

/** Claude stores Bash results as a JSON envelope; show its streams, not the wrapper. */
function readCommandOutput(raw: string): { stdout: string; stderr: string } {
  if (raw.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && "stdout" in parsed) {
        const { stdout, stderr } = parsed as { stdout?: unknown; stderr?: unknown };
        return {
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
        };
      }
    } catch {
      // Not an envelope; fall through to plain text.
    }
  }
  return { stdout: raw, stderr: "" };
}

export const BACKGROUND_COMMAND_NOTICE = /Output is being written to: \/\S+\.output\b/;
export const BACKGROUND_COMMAND_REFRESH_MS = 2_000;

export function commandOutputStreams(raw: string) {
  const { stdout, stderr } = readCommandOutput(raw);
  return { stdout: stdout.replace(ANSI_PATTERN, ""), stderr: stderr.replace(ANSI_PATTERN, "") };
}

export function formatCommandDuration(
  startedAt: DateTime.Utc | null,
  completedAt: DateTime.Utc | null,
): string | null {
  if (!startedAt || !completedAt) return null;
  const ms = DateTime.toEpochMillis(completedAt) - DateTime.toEpochMillis(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}
