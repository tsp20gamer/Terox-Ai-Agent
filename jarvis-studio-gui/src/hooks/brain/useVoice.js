/* JARVIS's voice, both ways (WebView speech, platform/webspeech.ts + stt.ts).
 *
 * useSpeech — talking: mute, stop, and `speak` for lines outside a turn.
 * useVoice  — listening: push/tap-to-talk (on-device or cloud transcription → brain),
 *             the phone's assistant button (AssistInbox.kt), and "Hey Jarvis". The wake
 *             word stays an app-global singleton (syncWakeWord): the effect only hands
 *             it the wanted config and never tears it down (CLAUDE.md rule 6). */

import { useCallback, useEffect, useRef, useState } from "react";
import { closeAssist, nativeVoiceInput, pollAssist } from "../../brain/platform";
import { webSpeechTTS } from "../../brain/platform/webspeech";
import {
  MicRecorder,
  endsOnJoiner,
  isNoiseTranscript,
  joinChain,
  transcribe,
} from "../../brain/platform/stt";
import { syncWakeWord } from "../../brain/platform/wakeword";
import { saveStored } from "./storage";

// Longest a single push-to-talk recording may run before it sends itself. Without
// a ceiling a forgotten second tap leaves listeningRef true, and isBusy() reads it,
// so "Hey Jarvis" goes quietly dead for the rest of the session.
const MAX_LISTEN_MS = 30_000;
// Listening for the rest of a chain (see sendHeard): the speaker stopped mid-sentence, so
// the rest comes at once or not at all. The wake capture's own no-speech limit, not
// tap-to-talk's 8 s, which a false "…then." would sit through before being sent.
const CHAIN_NO_SPEECH_MS = 4_000;
const NATIVE_POLL_MS = 150;
const PROCESSING_LIMIT_MS = 10_000;
const BUSY_WARNING = "Still working on your last request — STOP cancels it.";

export function useSpeech({ setStatus, busyRef, listeningRef, listenStartingRef }) {
  const [muted, setMutedState] = useState(false);
  const mutedRef = useRef(false); // read inside async sendMessage (state would be stale)

  const setMute = useCallback((next) => {
    const v = Boolean(next);
    mutedRef.current = v;
    setMutedState(v);
    if (v) webSpeechTTS.stop(); // muting mid-sentence cuts current speech
  }, []);
  const stopSpeech = useCallback(() => {
    webSpeechTTS.stop();
    setStatus("idle");
  }, [setStatus]);

  // Speak a line via device TTS (unless muted). Used by the greeting + anywhere we
  // talk outside the sendMessage flow. Never gets the status stuck.
  const speak = useCallback(
    async (text) => {
      // Not into an open mic: the assistant button can start recording before the greeting.
      if (mutedRef.current || !text || listeningRef.current || listenStartingRef.current) return;
      try {
        setStatus("speaking");
        await webSpeechTTS.speak(text);
      } finally {
        if (!busyRef.current && !listeningRef.current) setStatus("idle");
      }
    },
    [setStatus, busyRef, listeningRef, listenStartingRef],
  );

  return { muted, mutedRef, setMute, stopSpeech, speak };
}

export function useVoice({
  stored,
  setStored,
  secretsReady,
  setStatus,
  busyRef,
  brainRef,
  listeningRef,
  listenStartingRef,
  voiceMarksRef,
  sendMessage,
  pushWarning,
  warmUp,
}) {
  const [voiceActive, setVoiceActive] = useState(false);
  const wakeCancelled = useRef(false);
  const wakeListening = useRef(false);
  const micRef = useRef(null); // MicRecorder (cloud push-to-talk)
  const nativeSessionRef = useRef(0);
  const nativePollRef = useRef(undefined);
  const finishingNativeRef = useRef(false);
  const finishingCloudRef = useRef(null);
  const useCloudSpeech = Boolean(stored.groqKey?.trim() || stored.vertexSaJson?.trim());
  const listenGenerationRef = useRef(0);
  // Hard ceiling on one push-to-talk recording (see startListen).
  const listenTimerRef = useRef(undefined);
  const finishListenRef = useRef(null);
  // The first part of a chain the speaker paused in, while the mic records the rest.
  const chainRef = useRef(null);

  const cancelNative = useCallback((session) => {
    clearTimeout(nativePollRef.current);
    return nativeVoiceInput("cancel", session).catch(() => {});
  }, []);

  // ── Voice input ──────────────────────────────────────────────────────
  // `autoSend`: send when the speaker stops (tap-to-talk, assistant button). Hold-to-talk
  // callers leave it off and call finishListen on release. `chain`: the first part of a
  // chain cut by a pause; finishListen sends it with what this recording hears.
  const startListen = useCallback(
    async ({ autoSend, chain } = {}) => {
      if (
        busyRef.current ||
        listeningRef.current ||
        listenStartingRef.current ||
        finishingNativeRef.current ||
        finishingCloudRef.current !== null
      )
        return false;
      const generation = ++listenGenerationRef.current;
      listenStartingRef.current = true;
      let session = 0;
      try {
        webSpeechTTS.stop();
        if (useCloudSpeech) {
          if (!micRef.current) micRef.current = new MicRecorder();
          await micRef.current.start();
        } else {
          const result = await nativeVoiceInput("start");
          session = result.session;
          if (generation === listenGenerationRef.current && result.state !== "listening") {
            pushWarning(
              result.message ||
                "On-device speech recognition is unavailable. Use typing or add a speech provider in Settings.",
            );
            return false;
          }
        }
        if (generation !== listenGenerationRef.current) {
          if (session) await cancelNative(session);
          else if (useCloudSpeech) await micRef.current.stop();
          return false;
        }
        nativeSessionRef.current = session;
        listeningRef.current = true;
        chainRef.current = chain || null;
        setVoiceActive(true);
        setStatus("listening");
        // The user talks for a few seconds: time enough to open the model's connection.
        warmUp?.();
        if (autoSend && session) {
          const poll = async () => {
            let result;
            try {
              result = await nativeVoiceInput("poll", session);
            } catch (error) {
              result = { state: "error", message: error.message };
            }
            if (
              generation !== listenGenerationRef.current ||
              !listeningRef.current ||
              nativeSessionRef.current !== session
            )
              return;
            if (result.state === "listening" || result.state === "processing") {
              nativePollRef.current = setTimeout(poll, NATIVE_POLL_MS);
            } else {
              void finishListenRef.current?.({ auto: true, nativeResult: result });
            }
          };
          nativePollRef.current = setTimeout(poll, NATIVE_POLL_MS);
        } else if (autoSend) {
          micRef.current.onSpeechEnd(
            (end) => {
              if (generation === listenGenerationRef.current)
                void finishListenRef.current?.({ auto: true, end });
            },
            chain ? CHAIN_NO_SPEECH_MS : undefined,
          );
        }
        // Tap-to-talk needs a second tap to send. If it never comes, listeningRef
        // stays true — and since isBusy() reads it, "Hey Jarvis" goes silently dead
        // for the rest of the session. Send what we have instead of hanging.
        clearTimeout(listenTimerRef.current);
        listenTimerRef.current = setTimeout(() => {
          void finishListenRef.current?.();
        }, MAX_LISTEN_MS);
        return true;
      } catch (e) {
        if (generation !== listenGenerationRef.current) return false;
        setVoiceActive(false);
        if (useCloudSpeech) {
          const recorder = micRef.current;
          micRef.current = null;
          await recorder?.stop().catch(() => {});
        }
        pushWarning("Couldn't start voice input: " + (e?.message || e));
        if (session) {
          nativeSessionRef.current = 0;
          await cancelNative(session);
        }
        listeningRef.current = false;
        setStatus("idle");
        return false;
      } finally {
        listenStartingRef.current = false;
      }
    },
    [
      useCloudSpeech,
      cancelNative,
      pushWarning,
      busyRef,
      listeningRef,
      listenStartingRef,
      setStatus,
      warmUp,
    ],
  );

  const cancelListen = useCallback(async () => {
    const cancelled = ++listenGenerationRef.current;
    wakeCancelled.current = true;
    const wasWake = wakeListening.current;
    wakeListening.current = false;
    setVoiceActive(false);
    clearTimeout(listenTimerRef.current);
    const wasListening = listeningRef.current || listenStartingRef.current;
    const wasFinishing = finishingNativeRef.current || finishingCloudRef.current !== null;
    finishingCloudRef.current = null;
    listeningRef.current = false;
    chainRef.current = null; // cancelled: the first part goes too
    const session = nativeSessionRef.current;
    nativeSessionRef.current = 0;
    if (session) {
      await cancelNative(session);
    } else if (wasListening && !listenStartingRef.current && micRef.current) {
      try {
        const recorder = micRef.current;
        micRef.current = null;
        await recorder.stop();
      } catch {
        /* Discard, never transcribe. */
      }
    }
    if (
      cancelled === listenGenerationRef.current &&
      (wasWake || wasListening || wasFinishing) &&
      !busyRef.current
    )
      setStatus("idle");
  }, [listeningRef, listenStartingRef, busyRef, setStatus, cancelNative]);

  useEffect(() => {
    const inputActive = () =>
      listeningRef.current ||
      listenStartingRef.current ||
      nativeSessionRef.current ||
      finishingCloudRef.current !== null;
    const stopWhenHidden = () => {
      if (document.visibilityState === "hidden" && inputActive()) void cancelListen();
    };
    document.addEventListener("visibilitychange", stopWhenHidden);
    return () => {
      document.removeEventListener("visibilitychange", stopWhenHidden);
      if (inputActive()) void cancelListen();
    };
  }, [cancelListen, listenStartingRef, listeningRef]);

  // Every spoken request goes out here: tap-to-talk, the assistant button and "Hey
  // Jarvis". `heard` (when it was heard, for the turn timings) also marks it as said
  // aloud, so the reply stays short (`spoken`, brain/index.ts). One that a pause ended
  // (`cut`) on a joiner — "turn on the torch and" — was cut mid-chain, not finished
  // (2026-12-04, "chained commands hardly work"): the mic opens again at once, as for
  // tap-to-talk, and finishListen sends both parts as one request. A second tap or a
  // released hold is the user's own end and isn't second-guessed.
  const sendHeard = useCallback(
    async (text, heard, cut) => {
      try {
        if (cut && endsOnJoiner(text)) {
          const before = listenGenerationRef.current;
          if (await startListen({ autoSend: true, chain: text })) return;
          // Cancel during a restart must also discard the first half of the command.
          if (listenGenerationRef.current !== before + 1) return;
          text = joinChain(text, ""); // the mic wouldn't open: the first part alone
        }
        if (!text) {
          setStatus((cur) => (cur === "thinking" ? "idle" : cur));
          return;
        }
        voiceMarksRef.current = heard;
        await sendMessage(text); // appends the user bubble + asks the brain
      } finally {
        if (!listeningRef.current && !listenStartingRef.current) setVoiceActive(false);
      }
    },
    [startListen, sendMessage, setStatus, voiceMarksRef, listeningRef, listenStartingRef],
  );

  // Stop recording, transcribe, and send the recognised text as a turn. `end`: how the
  // speaker stopped, when the recording ended by itself (MicRecorder.onSpeechEnd).
  const finishListen = useCallback(
    async ({ auto, end, nativeResult } = {}) => {
      if (!listeningRef.current) return;
      const session = nativeSessionRef.current;
      const generation = listenGenerationRef.current;
      const heardAt = Date.now();
      const chain = chainRef.current;
      chainRef.current = null;
      clearTimeout(listenTimerRef.current);
      listeningRef.current = false;
      setStatus("thinking");
      if (session) {
        clearTimeout(nativePollRef.current);
        finishingNativeRef.current = true;
        let result;
        try {
          result = nativeResult || (await nativeVoiceInput("stop", session));
          while (
            generation === listenGenerationRef.current &&
            (result.state === "listening" || result.state === "processing")
          ) {
            if (Date.now() - heardAt >= PROCESSING_LIMIT_MS) {
              result = {
                state: "error",
                message: "Speech recognition timed out. Please try again.",
              };
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, NATIVE_POLL_MS));
            if (generation !== listenGenerationRef.current) break;
            result = await nativeVoiceInput("poll", session);
          }
        } catch (error) {
          result = { state: "error", message: error.message };
        } finally {
          if (nativeSessionRef.current === session) {
            await cancelNative(session);
            nativeSessionRef.current = 0;
          }
          finishingNativeRef.current = false;
        }
        if (generation !== listenGenerationRef.current) return;
        if (result.state === "error") {
          pushWarning(result.message || "Speech recognition failed.");
          setVoiceActive(false);
          setStatus("idle");
          return;
        }
        const transcript = result.state === "done" ? result.text || "" : "";
        await sendHeard(
          chain ? joinChain(chain, transcript) : transcript,
          { heardAt, transcribedAt: Date.now(), silenceMs: 0 },
          auto,
        );
        return;
      }
      const recorder = micRef.current;
      micRef.current = null; // A cancelled result must not affect a newer recorder.
      finishingCloudRef.current = generation;
      let text = "";
      try {
        let blob = null;
        try {
          blob = await recorder?.stop();
        } catch {
          /* Discard a failed recording. */
        }
        if (generation !== listenGenerationRef.current) return;
        // Nothing said after a chain's first part: skip cloud transcription.
        const silent = Boolean(chain && end && !end.heard);
        if (blob && (stored.groqKey || stored.vertexSaJson) && !silent) {
          try {
            text = await transcribe(blob, {
              groqKey: stored.groqKey,
              vertexSaJson: stored.vertexSaJson,
            });
          } catch (e) {
            if (generation === listenGenerationRef.current) {
              pushWarning("Transcription failed: " + (e?.message || e));
            }
          }
        }
      } finally {
        if (finishingCloudRef.current === generation) finishingCloudRef.current = null;
      }
      if (generation !== listenGenerationRef.current) return;
      // An auto-send may have heard nothing: don't send what Whisper invents for silence.
      if ((auto || chain) && isNoiseTranscript(text)) text = "";
      // A chain's first part goes with what came after it, or alone without its joiner.
      if (chain) text = joinChain(chain, text);
      await sendHeard(
        text,
        { heardAt, transcribedAt: Date.now(), silenceMs: end?.silenceMs ?? 0 },
        auto,
      );
    },
    [
      stored.groqKey,
      stored.vertexSaJson,
      sendHeard,
      pushWarning,
      listeningRef,
      setStatus,
      cancelNative,
    ],
  );

  // startListen's auto-send timer needs finishListen, which is defined after it.
  useEffect(() => {
    finishListenRef.current = finishListen;
  }, [finishListen]);

  // Tap-to-talk: tap to start; it sends when you stop talking, or on a second tap.
  const triggerListen = useCallback(() => {
    if (wakeListening.current) return;
    if (listeningRef.current) finishListen();
    else startListen({ autoSend: true });
  }, [startListen, finishListen, listeningRef]);

  // A voice request that comes while JARVIS is busy (the assistant button, "Hey Jarvis"):
  // a reply being spoken stops, so the request can be heard; a turn still working says
  // so, and the request is dropped, never queued. True once JARVIS is free to listen.
  const freeToListen = useCallback(async () => {
    webSpeechTTS.stop(); // over a spoken reply: stop talking and listen
    if (busyRef.current) await new Promise((resolve) => setTimeout(resolve, 200));
    if (busyRef.current) pushWarning(BUSY_WARNING);
    return !busyRef.current;
  }, [busyRef, pushWarning]);

  // The phone's assistant button (AssistInbox.kt): JARVIS comes forward already listening,
  // as a sheet over the app the user was in (`assistCompact`). The sheet is polled from
  // the first frame; the press waits for the Keystore keys, or a cold start would say
  // there's no voice key. Native drops a press after 20 s, and so does this.
  const [assistCompact, setAssistCompact] = useState(false);
  const assistPressRef = useRef(0);
  useEffect(() => {
    let disposed = false;
    let polling = false;
    const tick = async () => {
      if (disposed || polling) return;
      // Native leaves the sheet whenever JARVIS leaves the screen (MainActivity.onStop).
      if (document.visibilityState !== "visible") return setAssistCompact(false);
      polling = true;
      const { pressed, compact } = await pollAssist();
      polling = false;
      if (disposed || document.visibilityState !== "visible") return;
      setAssistCompact(compact);
      if (pressed) assistPressRef.current = Date.now();
      if (!assistPressRef.current || !secretsReady || !brainRef.current) return;
      const fresh = Date.now() - assistPressRef.current < 20_000;
      assistPressRef.current = 0;
      if (!fresh) return;
      if (await freeToListen() && !disposed && document.visibilityState === "visible") void startListen({ autoSend: true });
    };
    void tick();
    const id = setInterval(tick, 500);
    document.addEventListener("visibilitychange", tick);
    return () => {
      disposed = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [secretsReady, startListen, freeToListen, brainRef]);

  // Leave the sheet: `full` opens the whole app, otherwise back to the app it covered.
  const leaveAssist = useCallback(async (full = false) => {
    setAssistCompact(await closeAssist(full));
  }, []);

  // ── "Hey Jarvis" wake word (on-device openWakeWord via tauri-plugin-phone) ──
  // Runs whenever the toggle is on and a transcription credential exists. The
  // native engine listens locally for free; on detection we record the command,
  // transcribe it (Groq Whisper or Vertex Chirp) and hand it to the brain.
  const [wakeTriggered, setWakeTriggered] = useState(0);
  const alwaysOn = stored.wakeWord !== false; // default ON once a key exists
  // The wake singleton keeps the callbacks it was started with, so it reaches these
  // through a ref that always holds the current ones.
  const wakeHandlersRef = useRef(null);
  useEffect(() => {
    wakeHandlersRef.current = { sendHeard, freeToListen };
  }, [sendHeard, freeToListen]);
  const setAlwaysOnMode = useCallback(
    (on) => {
      setStored((prev) => {
        const next = { ...prev, wakeWord: Boolean(on) };
        saveStored(next);
        return next;
      });
    },
    [setStored],
  );

  useEffect(() => {
    const groqKey = (stored.groqKey || "").trim();
    const saJson = (stored.vertexSaJson || "").trim();
    // Hand the desired state to the app-global singleton (brain/platform/wakeword).
    // We deliberately do NOT create/destroy the engine here or tear it down on
    // cleanup: the wake engine is an Android foreground service meant to outlive the
    // React tree, and coupling it to this effect's mount/unmount was the actual bug
    // (StrictMode + rapid startup re-renders tore its async native boot down
    // mid-flight, so start_wake_word never dispatched). syncWakeWord() is idempotent
    // by config signature — calling it every render is fine — and turns the engine
    // off itself when the toggle/keys go away (opts=null below).
    const wanted =
      alwaysOn && (groqKey || saJson)
        ? {
            groqKey,
            vertexSaJson: saJson,
            transcribe: (blob, o) => transcribe(blob, { groqKey, vertexSaJson: saJson, ...o }),
            isBusy: () =>
              busyRef.current ||
              listeningRef.current ||
              listenStartingRef.current ||
              finishingCloudRef.current !== null ||
              finishingNativeRef.current,
            // While the tap-to-talk mic is open it is already recording what's said.
            onBusy: async () =>
              !listeningRef.current &&
              !listenStartingRef.current &&
              finishingCloudRef.current === null &&
              !finishingNativeRef.current &&
              Boolean(await wakeHandlersRef.current?.freeToListen()) &&
              !listeningRef.current,
            onStatus: (s) => {
              wakeListening.current = s === "listening";
              if (wakeListening.current) {
                wakeCancelled.current = false;
                setStatus("listening");
              } else if (!listeningRef.current)
                setStatus((cur) => (cur === "listening" ? "idle" : cur));
            },
            // The wake capture always ends by itself (a pause, nothing said, its ceiling),
            // so a command that stops on a joiner listens on for the rest (sendHeard).
            onCommand: (text, heard) => {
              if (
                wakeCancelled.current ||
                listeningRef.current ||
                listenStartingRef.current ||
                busyRef.current
              )
                return;
              setWakeTriggered((n) => n + 1);
              void wakeHandlersRef.current?.sendHeard(text, heard, true);
            },
            onError: (msg) => pushWarning(`Wake word: ${msg}`),
            onFatal: (msg) => pushWarning(`“Hey Jarvis” stopped: ${msg}`),
          }
        : null;
    syncWakeWord(wanted);
    return undefined; // singleton owns lifecycle across re-renders — no teardown here
  }, [
    alwaysOn,
    stored.groqKey,
    stored.vertexSaJson,
    pushWarning,
    busyRef,
    listeningRef,
    listenStartingRef,
    setStatus,
  ]);

  return {
    startListen,
    cancelListen,
    finishListen,
    triggerListen,
    voiceActive,
    assistCompact,
    leaveAssist,
    wakeTriggered,
    alwaysOn,
    setAlwaysOnMode,
  };
}
