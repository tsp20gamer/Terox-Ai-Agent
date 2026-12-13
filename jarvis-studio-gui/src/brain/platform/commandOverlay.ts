import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "../tools/httpClient";
import type { ToolActivityState } from "../toolActivity";

async function waitForOverlay(work: Promise<void> | undefined): Promise<void> {
  if (!work) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 250);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type CommandOverlayRow = {
  id: string;
  label: string;
  state: ToolActivityState | "needs_message" | "needs_input" | "needs_retry";
};

export function createCommandOverlay(
  id: string,
  labels: Record<string, string>,
  onNeedsPermission: () => void,
  onStop: () => void,
) {
  if (!inTauri() || !/Android/i.test(navigator.userAgent)) return;
  const steps = new Map(
    Object.entries(labels).map(([step, label]): [string, CommandOverlayRow] => [
      step,
      { id: step, label, state: "queued" },
    ]),
  );
  let revision = 0;
  let available = true;
  let finished = false;
  let visible = false;
  let watcher: ReturnType<typeof setInterval> | undefined;
  let readInFlight: Promise<void> | undefined;
  let deliverDraft: ((text: string | null) => void) | undefined;
  let draftStep: string | undefined;
  let retry: { step: string; resolve: (answer: string | null) => void } | undefined;
  const refresh = () => {
    if (finished || !visible) return;
    readInFlight ??= invoke<{
      active?: boolean;
      stopped?: boolean;
      draft?: string;
      draftStep?: string;
      retryStep?: string;
    }>("plugin:phone|command_overlay", { id, revision: 0, rows: [], finished: false })
      .then((reply) => {
        if (finished) return;
        visible = reply?.active === true;
        if (!visible) {
          clearInterval(watcher);
          watcher = undefined;
        }
        if (reply?.stopped) onStop();
        else if (reply?.draft && reply.draftStep === draftStep) deliverDraft?.(reply.draft);
        else if (retry && reply?.retryStep === retry.step) {
          retry.resolve("retry");
          retry = undefined;
        }
      })
      .catch(() => {})
      .finally(() => {
        readInFlight = undefined;
      });
    return readInFlight;
  };
  const publish = async () => {
    if (!available) return;
    try {
      const reply = await invoke<{ ok?: boolean; needsPermission?: boolean }>(
        "plugin:phone|command_overlay",
        {
          id,
          revision: ++revision,
          rows: [...steps.values()],
          finished,
        },
      );
      if (reply?.needsPermission && available) {
        available = false;
        onNeedsPermission();
      }
      if (reply?.ok && !finished && !watcher) {
        visible = true;
        watcher = setInterval(() => void refresh(), 200);
      }
    } catch {
      available = false;
    }
  };

  return {
    refresh: () => waitForOverlay(refresh()),
    async waitForDraft(step: string) {
      if (finished) return null;
      return new Promise<string | null>((resolve) => {
        deliverDraft?.(null);
        draftStep = step;
        deliverDraft = (value) => {
          deliverDraft = undefined;
          draftStep = undefined;
          resolve(value);
        };
      });
    },
    // Establish the Android window before the app launch. A slow bridge must never block the command.
    start: () => waitForOverlay(publish()),
    waitForRetry(step: string): Promise<string | null> {
      retry?.resolve(null);
      return new Promise((resolve) => { retry = { step, resolve }; });
    },
    rename(step: string, label: string) {
      const row = steps.get(step);
      if (finished || !row || row.label === label) return;
      steps.set(step, { ...row, label });
      void publish();
    },
    update(step: string, state: CommandOverlayRow["state"]) {
      const row = steps.get(step);
      if (finished || !row || row.state === state) return;
      steps.set(step, { ...row, state });
      void publish();
    },
    finish() {
      finished = true;
      clearInterval(watcher);
      deliverDraft?.(null);
      retry?.resolve(null);
      retry = undefined;
      for (const [step, row] of steps) {
        if (["queued", "needs_message", "needs_input", "needs_retry"].includes(row.state)) {
          steps.set(step, { ...row, state: "not_run" });
        } else if (["running", "waiting_for_approval"].includes(row.state)) {
          steps.set(step, { ...row, state: "unconfirmed" });
        }
      }
      void publish();
    },
  };
}

export async function requestCommandOverlayPermission(): Promise<void> {
  const reply = await invoke<{ ok?: boolean }>("plugin:phone|request_overlay_permission");
  if (!reply?.ok) throw new Error("Android overlay settings unavailable.");
}
