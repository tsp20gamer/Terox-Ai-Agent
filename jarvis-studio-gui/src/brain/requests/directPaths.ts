/**
 * Requests that run without a model turn (ARCHITECTURE §3 "Direct paths"): complete
 * direct commands and chains of them, plain notification reads, local weather and image
 * creation. Each still goes through validation, the single dispatcher and the journal
 * (`standalone`), and is saved to the history like any turn.
 */

import { configReady, type BrainConfig } from "../config";
import type { ToolCall, ToolResult } from "../types";
import { directChainReply, directStep } from "../directCommands";
import { toolPalette, toSpec } from "../tools/registry";
import type { AvailabilityMap } from "../tools/availability";
import type { DispatchDeps } from "../tools/dispatch";
import { validateToolCall } from "../tools/validation";
import {
  isComplexTask,
  isDirectNotificationRequest,
  isDirectWeatherRequest,
  isImageGenerationRequest,
} from "../modelPolicy";
import { traceOf } from "../conversation";
import type { ChatRequestContext, CommandInput } from "../index";
import { type YouTubeCommand, type YouTubeDestination, youtubeDestination, videoDestination } from "../youtubeCommands";
import { rememberTurn } from "./history";
import { standalone } from "./standalone";
import { createCommandOverlay } from "../platform/commandOverlay";
import {
  activityToolName,
  emitToolActivity,
  toolActivity,
  type ToolActivityContext,
  type ToolActivityState,
} from "../toolActivity";
import type { BrainContext, TurnOutput } from "./context";

/** A matched direct command (directCommands.ts), run if the palette allows it. Undefined
 *  means it didn't validate and the request goes on to a model turn. */
export async function directCommandTurn(
  ctx: BrainContext,
  direct: ToolCall,
  config: BrainConfig,
  deps: DispatchDeps,
  text: string,
  display: string | undefined,
  request: ChatRequestContext | undefined,
): Promise<TurnOutput | undefined> {
  const availability = await deps.getToolAvailability?.();
  const available = toolPalette(config, { availability });
  if (validDirectCall(direct, available)) {
    const result = (await runDirectSteps(ctx, [direct], deps, request, availability, text))[0] ?? {
      ok: false,
      error: "cancelled",
      summary: "Stopped.",
    };
    await rememberTurn(ctx, { role: "user", content: text, display }, request);
    result.call = { name: direct.name, args: direct.args ?? {} };
    const reply = result.summary;
    await rememberTurn(
      ctx,
      { role: "assistant", content: reply, trace: traceOf([result]) },
      request,
    );
    return { reply, toolResults: [result], status: result.result?.status };
  }
  return unavailableReply(config, [direct], availability);
}

export async function youtubeTurn(
  ctx: BrainContext, command: YouTubeCommand, config: BrainConfig, deps: DispatchDeps,
  text: string, display: string | undefined, request: ChatRequestContext | undefined,
): Promise<TurnOutput> {
  const availability = await deps.getToolAvailability?.();
  const call: ToolCall = {
    id: crypto.randomUUID(), name: "open_website", args: { url: "https://www.youtube.com/" },
  };
  if (!validDirectCall(call, toolPalette(config, { availability }))) {
    return { reply: availability?.open_website?.reason ?? "YouTube links are unavailable here.", toolResults: [] };
  }
  const lookup = command.action !== "search" || !command.query ? toolActivity("web_search") : undefined;
  const open = toolActivity("open_website");
  const labels = {
    ...(lookup ? { [lookup.id]: command.action === "search" ? "Get search details" : "Find YouTube video" } : {}),
    [open.id]: "Open in YouTube",
  };
  const publishPlan = () => {
    try { request?.onCommandPlan?.({ ...labels }); } catch { /* Screen observer only. */ }
  };
  publishPlan();
  const overlay = request?.onCommandOverlayPermission
    ? createCommandOverlay(request.replyId, labels, request.onCommandOverlayPermission, () => request.stopCommandOverlay?.())
    : undefined;
  const setStep = (step: ToolActivityContext, state: ToolActivityState) => {
    emitToolActivity(deps.onToolActivity, step, state);
    overlay?.update(step.id, state);
  };
  const prompt = request?.requestCommandInput;
  const ask = async (input: CommandInput, retry = false) => {
    if (!prompt || deps.shouldStopPhoneTask?.()) return null;
    const overlayAnswer = retry && lookup ? overlay?.waitForRetry(lookup.id) : undefined;
    if (lookup) overlay?.update(lookup.id, retry ? "needs_retry" : "needs_input");
    const answer = await prompt({ ...input, stepId: lookup?.id }, overlayAnswer);
    await overlay?.refresh();
    return deps.shouldStopPhoneTask?.() ? null : answer;
  };
  if (lookup) setStep(lookup, "queued");
  setStep(open, "queued");
  let lookupFinished = false;
  let openStarted = false;
  try {
    await overlay?.start();
    if (deps.shouldStopPhoneTask?.()) return { reply: "Stopped.", toolResults: [] };
    if (!command.query) {
      const answer = await ask({ question: "What should I search for on YouTube?", placeholder: "Video title or topic" });
      if (!answer?.trim()) return { reply: prompt ? "YouTube search cancelled." : "What should I search for on YouTube?", toolResults: [] };
      command = { ...command, query: answer.trim().slice(0, 150) };
    }
    if (lookup) setStep(lookup, "running");
    let destination: YouTubeDestination = await youtubeDestination(command, request?.signal);
    if (deps.shouldStopPhoneTask?.()) return { reply: "Stopped.", toolResults: [] };
    if (destination.lookupFailed && prompt) {
      const choice = await ask({
        question: "I couldn’t verify a video. Try the lookup again?",
        allowText: false,
        options: [
          { value: "retry", label: "Retry lookup" },
          { value: "fallback", label: destination.label },
        ],
      }, true);
      if (!choice) return { reply: "YouTube lookup cancelled.", toolResults: [] };
      if (choice === "retry") {
        if (lookup) setStep(lookup, "running");
        destination = await youtubeDestination(command, request?.signal);
      }
    }
    if (deps.shouldStopPhoneTask?.()) return { reply: "Stopped.", toolResults: [] };
    if (destination.choices && prompt) {
      const choice = await ask({
        question: "Which video should I open?",
        allowText: false,
        options: destination.choices.map((video) => ({ value: video.id, label: video.title, detail: video.channel })),
      });
      const selected = destination.choices.find((video) => video.id === choice);
      if (!selected) return { reply: "Video selection cancelled.", toolResults: [] };
      destination = videoDestination(selected);
    }
    if (lookup) {
      setStep(lookup, destination.lookupFailed ? "failed" : "completed");
      lookupFinished = true;
    }
    labels[open.id] = destination.label;
    publishPlan();
    overlay?.rename(open.id, destination.label);
    await overlay?.refresh();
    if (deps.shouldStopPhoneTask?.()) return { reply: "Stopped.", toolResults: [] };
    call.args = { url: destination.url };
    openStarted = true;
    const result = await standalone(ctx, toSpec(call.name, call.args), {
      ...deps,
      getToolAvailability: async () => availability ?? {},
      onToolActivity: (event) => {
        overlay?.update(event.id, event.state);
        deps.onToolActivity?.(event);
      },
    }, text, call.name, open);
    if (result.error === "cancelled") setStep(open, "stopped");
    result.call = { name: call.name, args: call.args };
    const reply = result.ok ? destination.summary : result.summary;
    await rememberTurn(ctx, { role: "user", content: text, display }, request);
    await rememberTurn(ctx, { role: "assistant", content: reply, trace: traceOf([result]) }, request);
    return { reply, toolResults: [result], status: result.result?.status };
  } finally {
    if (lookup && !lookupFinished) setStep(lookup, "stopped");
    if (!openStarted) setStep(open, "not_run");
    overlay?.finish();
  }
}

// For a recognised command, a missing platform capability cannot be fixed by adding an AI key.
function unavailableReply(config: BrainConfig, calls: ToolCall[], availability?: AvailabilityMap): TurnOutput | undefined {
  if (configReady(config)) return undefined;
  const blocked = calls.map((call) => availability?.[call.name]).find((item) => item?.state === "unavailable");
  const reason = blocked?.reason || "This command is unavailable on this device. Check the app and its permissions.";
  return { reply: calls.length > 1 ? "No steps ran. " + reason : reason, toolResults: [] };
}

/**
 * A matched chain of direct commands (directCommands.ts `directChain`), each step run in
 * order through `standalone` like a lone direct command. Undefined when any step doesn't
 * validate: then the whole request goes on to a model turn. The steps are independent, so
 * a failed one doesn't stop the next; STOP does, and the reply names what never ran. The
 * reply and status come from the receipts alone (rule 3).
 */
export async function directChainTurn(
  ctx: BrainContext,
  calls: ToolCall[],
  config: BrainConfig,
  deps: DispatchDeps,
  text: string,
  display: string | undefined,
  request: ChatRequestContext | undefined,
): Promise<TurnOutput | undefined> {
  const availability = await deps.getToolAvailability?.();
  const available = toolPalette(config, { availability });
  if (calls.some((call) => !validDirectCall(call, available))) return unavailableReply(config, calls, availability);
  const ran = await runDirectSteps(ctx, calls, deps, request, availability);
  const { reply, status } = directChainReply(ran, calls.slice(ran.length));
  await rememberTurn(ctx, { role: "user", content: text, display }, request);
  // Every step: the reply quotes each one's result, and a result saved without its call
  // reads to a later model as an answer to copy (withToolTrace).
  await rememberTurn(
    ctx,
    { role: "assistant", content: reply, trace: traceOf(ran, calls.length) },
    request,
  );
  return { reply, toolResults: ran, status };
}

function needsMessageText(call: ToolCall): boolean {
  return call.name === "send_message" && call.args?.text === "";
}

function validDirectCall(call: ToolCall, palette: ReturnType<typeof toolPalette>): boolean {
  // Validate the recipient and channel even when the text still needs to be supplied.
  const args = call.args ?? {};
  const probe = call.name === "send_message"
    ? { ...call, args: { ...args, to: args.to === "" ? "Recipient" : args.to, text: needsMessageText(call) ? "Draft" : args.text } }
    : call;
  return !validateToolCall(probe, palette);
}

async function runDirectSteps(
  ctx: BrainContext,
  calls: ToolCall[],
  deps: DispatchDeps,
  request: ChatRequestContext | undefined,
  availability: AvailabilityMap | undefined,
  objective?: string,
): Promise<ToolResult[]> {
  const names = calls.map(directStep);
  const activities = calls.map((call) => {
    const spec = toSpec(call.name, call.args);
    return toolActivity(activityToolName(spec), spec);
  });
  const labels = Object.fromEntries(activities.map((step, i) => [step.id, names[i]]));
  try {
    request?.onCommandPlan?.(labels);
  } catch {
    /* Screen observer only. */
  }
  for (const activity of activities) emitToolActivity(deps.onToolActivity, activity, "queued");
  const overlay =
    request?.onCommandOverlayPermission && calls.some((call) => call.name === "open_application" || call.name === "open_website")
      ? createCommandOverlay(request.replyId, labels, request.onCommandOverlayPermission, () =>
          request.stopCommandOverlay?.(),
        )
      : undefined;
  const directDeps: DispatchDeps = {
    ...deps,
    getToolAvailability: async () => availability ?? {},
    ...(overlay &&
      deps.authorizePhoneAction && {
        authorizePhoneAction: async (approval) => {
          const decision = await deps.authorizePhoneAction!(approval);
          await overlay.refresh();
          return decision;
        },
      }),
    onToolActivity: (event) => {
      overlay?.update(event.id, event.state);
      deps.onToolActivity?.(event);
    },
  };
  const ran: ToolResult[] = [];
  try {
    await overlay?.start();
    for (const [index, call] of calls.entries()) {
      await overlay?.refresh();
      if (deps.shouldStopPhoneTask?.()) break;
      // A separate journaled run preserves distinct receipts for repeated commands.
      const result = await executeDirectStep(
        ctx,
        call,
        activities[index],
        directDeps,
        objective ?? names[index],
        request,
        overlay,
      );
      if (result.error === "cancelled") break;
      result.call = { name: call.name, args: call.args ?? {} };
      ran.push(result);
    }
    for (const activity of activities.slice(ran.length))
      emitToolActivity(directDeps.onToolActivity, activity, "not_run");
    return ran;
  } finally {
    overlay?.finish();
  }
}

async function executeDirectStep(
  ctx: BrainContext,
  call: ToolCall,
  activity: ToolActivityContext,
  deps: DispatchDeps,
  objective: string,
  request?: ChatRequestContext,
  overlay?: ReturnType<typeof createCommandOverlay>,
): Promise<ToolResult> {
  const spec = toSpec(call.name, call.args);
  const prompt = request?.requestCommandInput;
  const clarifyContact = prompt && (spec.type === "message" || spec.type === "call")
    ? async (question: string, names: string[]) => {
        overlay?.update(activity.id, "needs_input");
        const answer = await prompt({
          question, stepId: activity.id, placeholder: "Full name or phone number",
          options: names.map((name) => ({ value: name, label: name })),
        });
        await overlay?.refresh();
        if (answer) overlay?.update(activity.id, "running");
        return answer?.trim() || null;
      }
    : undefined;
  if (spec.type === "message" && !spec.to) {
    const answer = await clarifyContact?.("Who should I message?", []);
    if (!answer || deps.shouldStopPhoneTask?.()) {
      emitToolActivity(deps.onToolActivity, activity, "not_run");
      return { ok: false, error: prompt ? "cancelled" : "recipient_required", summary: "Who should I message?" };
    }
    spec.to = answer;
  }
  if (needsMessageText(call)) {
    const recipient = String(spec.to);
    let dictatedDraft: Promise<string | null> | undefined;
    if (request?.requestMessageText && !deps.shouldStopPhoneTask?.()) {
      dictatedDraft = overlay?.waitForDraft(activity.id);
      overlay?.update(activity.id, "needs_message");
    }
    const text =
      !deps.shouldStopPhoneTask?.() &&
      (await (dictatedDraft
        ? request?.requestMessageText?.(recipient, String(spec.app), dictatedDraft)
        : request?.requestMessageText?.(recipient, String(spec.app))));
    await overlay?.refresh();
    if (!text || deps.shouldStopPhoneTask?.()) {
      emitToolActivity(deps.onToolActivity, activity, "not_run");
      return {
        ok: false,
        error: deps.shouldStopPhoneTask?.() ? "cancelled" : "message_text_required",
        summary: request?.requestMessageText
          ? `No message sent to ${recipient}.`
          : `What should the message to ${recipient} say?`,
      };
    }
    spec.text = text.trim();
  }
  return standalone(ctx, spec, { ...deps, clarifyContact }, objective, call.name, activity);
}

/** A plain notification read or local weather, answered by its tool alone; undefined for
 *  anything else. Neither asks a model, so it runs with no AI key set up too. */
export function directReadTurn(
  ctx: BrainContext,
  deps: DispatchDeps,
  text: string,
  display: string | undefined,
  request: ChatRequestContext | undefined,
): Promise<TurnOutput> | undefined {
  // A plain notification read uses the existing permission-checked reader and
  // its code-redacted display text. A fallback model had twice answered without
  // calling it, ending in a false action-claim warning despite valid access.
  if (isDirectNotificationRequest(text))
    return notificationsTurn(ctx, deps, text, display, request);

  // Local weather is already phrased by the verified HTTP tool. Asking a model
  // to restate it and another to review that wording delayed chat by 30s after
  // the action log had the answer. Keep the same dispatcher/journal/memory path.
  if (isDirectWeatherRequest(text)) return weatherTurn(ctx, deps, text, display, request);
  return undefined;
}

/** A picture request, answered by the image model alone; undefined for anything else. */
export function directImageTurn(
  ctx: BrainContext,
  deps: DispatchDeps,
  text: string,
  display: string | undefined,
  request: ChatRequestContext | undefined,
): Promise<TurnOutput> | undefined {
  // Image creation never needs a text model to deliberate about a tool call.
  // Route it directly to the image-only path, which also ensures an image
  // request cannot accidentally consume a dumb/smart/very-smart chat route.
  if (isImageGenerationRequest(text) && !isComplexTask(text))
    return imageTurn(ctx, deps, text, display, request);
  return undefined;
}

async function notificationsTurn(
  ctx: BrainContext,
  deps: DispatchDeps,
  text: string,
  display: string | undefined,
  request: ChatRequestContext | undefined,
): Promise<TurnOutput> {
  const notices = await standalone(ctx, { type: "notifications" }, deps, text);
  await rememberTurn(ctx, { role: "user", content: text, display }, request);
  notices.call = { name: "read_notifications", args: {} };
  await rememberTurn(
    ctx,
    { role: "assistant", content: notices.summary, trace: traceOf([notices]) },
    request,
  );
  return { reply: notices.summary, toolResults: [notices], status: notices.result?.status };
}

async function weatherTurn(
  ctx: BrainContext,
  deps: DispatchDeps,
  text: string,
  display: string | undefined,
  request: ChatRequestContext | undefined,
): Promise<TurnOutput> {
  const weather = await standalone(ctx, { type: "weather" }, deps, text);
  await rememberTurn(ctx, { role: "user", content: text, display }, request);
  weather.call = { name: "get_weather", args: {} };
  await rememberTurn(
    ctx,
    { role: "assistant", content: weather.summary, trace: traceOf([weather]) },
    request,
  );
  return { reply: weather.summary, toolResults: [weather], status: weather.result?.status };
}

async function imageTurn(
  ctx: BrainContext,
  deps: DispatchDeps,
  text: string,
  display: string | undefined,
  request: ChatRequestContext | undefined,
): Promise<TurnOutput> {
  const image = await standalone(ctx, { type: "generate_image", prompt: text }, deps);
  await rememberTurn(ctx, { role: "user", content: text, display }, request);
  await rememberTurn(ctx, { role: "assistant", content: image.summary }, request);
  return { reply: image.summary, toolResults: [image], status: image.result?.status };
}
