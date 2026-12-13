/* Voice requests (2026-12-04, "chained commands hardly work"): a command cut by a pause
 * on a joiner listens on for the rest, a wake heard while busy says why, and a wake's
 * command goes out as a spoken request. The mic, the recogniser and the wake engine are
 * stand-ins; the joiner rule itself is stt.ts's own. */
import { useEffect } from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mic = { done: null, noSpeechMs: undefined, starts: 0 };
let wake = null; // the options useVoice hands the wake singleton
let heard = ""; // what the recogniser writes for the next recording

vi.mock("../../brain/platform", () => ({
  closeAssist: vi.fn(async () => false),
  nativeVoiceInput: vi.fn(),
  pollAssist: vi.fn(async () => ({ pressed: false, compact: false })),
}));
vi.mock("../../brain/platform/webspeech", () => ({
  webSpeechTTS: { stop: vi.fn(), speak: vi.fn(async () => {}) },
}));
vi.mock("../../brain/platform/wakeword", () => ({
  syncWakeWord: (opts) => {
    wake = opts;
  },
}));
vi.mock("./storage", () => ({ saveStored: vi.fn() }));
vi.mock("../../brain/platform/stt", async (actual) => ({
  ...(await actual()),
  transcribe: vi.fn(async () => heard),
  MicRecorder: class {
    async start() {
      mic.starts += 1;
    }
    onSpeechEnd(done, noSpeechMs) {
      mic.done = done;
      mic.noSpeechMs = noSpeechMs;
    }
    async stop() {
      return new Blob(["audio"]);
    }
  },
}));

const { nativeVoiceInput } = await import("../../brain/platform");
const { transcribe } = await import("../../brain/platform/stt");
const { webSpeechTTS } = await import("../../brain/platform/webspeech");
const { useVoice } = await import("./useVoice");

let voice;
let props;
let renderer;
let sent; // each request: its text, and the marks that make it `spoken`
function App(input) {
  const value = useVoice(input);
  useEffect(() => {
    voice = value;
  });
  return null;
}

beforeEach(async () => {
  vi.stubGlobal("document", new EventTarget()); // never "visible": no assistant polling
  Object.assign(mic, { done: null, noSpeechMs: undefined, starts: 0 });
  heard = "";
  sent = [];
  const voiceMarksRef = { current: null };
  props = {
    stored: { groqKey: "gsk_test" },
    setStored: vi.fn(),
    secretsReady: true,
    setStatus: vi.fn(),
    busyRef: { current: false },
    brainRef: { current: {} },
    listeningRef: { current: false },
    listenStartingRef: { current: false },
    voiceMarksRef,
    // useChatTurns reads (and clears) the marks as the request goes out.
    sendMessage: vi.fn(async (text) => {
      sent.push({ text, marks: voiceMarksRef.current });
    }),
    pushWarning: vi.fn(),
    warmUp: vi.fn(),
  };
  await act(async () => {
    renderer = create(<App {...props} />);
  });
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.mocked(nativeVoiceInput).mockReset();
  vi.mocked(transcribe).mockClear();
});

/** "Hey Jarvis, <text>" as the wake listener hands it over. */
async function wakeSays(text) {
  await act(async () => wake.onCommand(text, { heardAt: 1, transcribedAt: 2 }));
}
/** The open mic hears the speaker stop (or, `heard: false`, nothing said). */
async function speakerStops(end = { heard: true, silenceMs: 1400 }) {
  await act(async () => mic.done(end));
}

describe("a spoken chain cut by a pause", () => {
  it("listens on after a wake command that stops on a joiner, and sends both parts as one", async () => {
    await wakeSays("turn on the torch and...");
    expect(props.sendMessage).not.toHaveBeenCalled();
    expect(props.listeningRef.current).toBe(true);
    expect(mic.noSpeechMs).toBe(4000);

    heard = "set an alarm for 7.";
    await speakerStops({ heard: true, silenceMs: 2000 });
    expect(sent).toEqual([
      {
        text: "turn on the torch and set an alarm for 7.",
        marks: expect.objectContaining({ silenceMs: 2000 }),
      },
    ]);
  });

  it("sends the first part alone when nothing more is said, without asking the recogniser", async () => {
    await wakeSays("turn on the torch and...");
    await speakerStops({ heard: false, silenceMs: 4000 });
    expect(transcribe).not.toHaveBeenCalled();
    expect(sent.map((s) => s.text)).toEqual(["turn on the torch"]);
  });

  it("does the same for tap-to-talk when the pause ended it", async () => {
    await act(async () => voice.triggerListen());
    heard = "Turn on the torch, then";
    await speakerStops();
    expect(props.sendMessage).not.toHaveBeenCalled();
    heard = "set an alarm for 7";
    await speakerStops();
    expect(sent.map((s) => s.text)).toEqual(["Turn on the torch, then set an alarm for 7"]);
  });

  it("takes a second tap as the user's own end", async () => {
    await act(async () => voice.triggerListen());
    heard = "Turn on the torch and";
    await act(async () => voice.triggerListen()); // the second tap: send now
    expect(mic.starts).toBe(1);
    expect(sent.map((s) => s.text)).toEqual(["Turn on the torch and"]);
  });
});

describe("Hey Jarvis", () => {
  it("sends a whole command at once, as a spoken request", async () => {
    await wakeSays("open YouTube.");
    expect(sent).toEqual([{ text: "open YouTube.", marks: { heardAt: 1, transcribedAt: 2 } }]);
  });

  /** A wake heard while busy: may it go ahead? */
  async function wakeWhileBusy() {
    vi.useFakeTimers();
    props.busyRef.current = true;
    let free;
    await act(async () => {
      const answer = wake.onBusy();
      await vi.advanceTimersByTimeAsync(300);
      free = await answer;
    });
    vi.useRealTimers();
    return free;
  }

  it("says why when a turn is still working, and drops the wake", async () => {
    expect(await wakeWhileBusy()).toBe(false);
    expect(props.pushWarning).toHaveBeenCalledWith(
      "Still working on your last request — STOP cancels it.",
    );
  });

  it("cuts a reply being read out short and goes ahead, as the assistant button does", async () => {
    // The turn ends once its spoken reply does.
    vi.mocked(webSpeechTTS.stop).mockImplementationOnce(() => {
      props.busyRef.current = false;
    });
    expect(await wakeWhileBusy()).toBe(true);
    expect(props.pushWarning).not.toHaveBeenCalled();
  });

  it("is ignored while the tap-to-talk mic is open: that is already recording it", async () => {
    props.listeningRef.current = true;
    let free;
    await act(async () => {
      free = await wake.onBusy();
    });
    expect(free).toBe(false);
    expect(props.pushWarning).not.toHaveBeenCalled();
  });
});

describe("on-device voice without speech provider keys", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    props = { ...props, stored: {} };
    await act(async () => renderer.update(<App {...props} />));
  });

  it("sends a native transcript without invoking cloud speech", async () => {
    vi.mocked(nativeVoiceInput)
      .mockResolvedValueOnce({ state: "listening", session: 1 })
      .mockResolvedValueOnce({ state: "done", session: 1, text: "Set an alarm for seven" })
      .mockResolvedValueOnce({ state: "idle", session: 1 });
    await act(async () => voice.triggerListen());
    await act(async () => vi.advanceTimersByTimeAsync(200));

    expect(nativeVoiceInput.mock.calls).toEqual([["start"], ["poll", 1], ["cancel", 1]]);
    expect(sent.map(({ text }) => text)).toEqual(["Set an alarm for seven"]);
    expect(mic.starts).toBe(0);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("discards a result when the user cancels while Android is processing", async () => {
    let completeStop;
    vi.mocked(nativeVoiceInput)
      .mockResolvedValueOnce({ state: "listening", session: 3 })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            completeStop = resolve;
          }),
      )
      .mockResolvedValueOnce({ state: "idle", session: 3 });
    await act(async () => voice.startListen());
    let finishing;
    await act(async () => {
      finishing = voice.finishListen();
    });
    await act(async () => voice.cancelListen());
    await act(async () => {
      completeStop({ state: "done", session: 3, text: "Open YouTube" });
      await finishing;
    });

    expect(nativeVoiceInput.mock.calls).toEqual([["start"], ["stop", 3], ["cancel", 3]]);
    expect(sent).toEqual([]);
    expect(props.listeningRef.current).toBe(false);
  });

  it("reports that the device lacks an on-device recognizer", async () => {
    vi.mocked(nativeVoiceInput).mockResolvedValueOnce({ state: "unavailable", session: 0 });
    await act(async () => voice.triggerListen());
    expect(props.pushWarning).toHaveBeenCalledWith(expect.stringContaining("unavailable"));
    expect(props.listeningRef.current).toBe(false);
  });
});

describe("cloud push-to-talk cancellation", () => {
  it("never sends a transcript that arrives after Cancel", async () => {
    let resolveTranscript;
    vi.mocked(transcribe).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTranscript = resolve;
        }),
    );
    await act(async () => voice.startListen());
    let finishing;
    await act(async () => {
      finishing = voice.finishListen();
    });
    expect(transcribe).toHaveBeenCalledOnce();
    await act(async () => voice.cancelListen());
    await act(async () => {
      resolveTranscript("This was cancelled");
      await finishing;
    });
    expect(sent).toEqual([]);
    expect(props.setStatus).toHaveBeenLastCalledWith("idle");
  });

  it("discards foreground dictation when the app goes to the background", async () => {
    await act(async () => voice.startListen({ autoSend: true }));
    const lateSilence = mic.done;
    await act(async () => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => lateSilence({ heard: true, silenceMs: 1600 }));
    expect(props.listeningRef.current).toBe(false);
    expect(transcribe).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
});

it("ignores the silence callback from a cancelled recording after a new one starts", async () => {
  await act(async () => voice.startListen({ autoSend: true }));
  const oldCallback = mic.done;
  await act(async () => voice.cancelListen());
  await act(async () => voice.startListen({ autoSend: true }));
  await act(async () => oldCallback({ heard: true }));
  expect(props.listeningRef.current).toBe(true);
  expect(transcribe).not.toHaveBeenCalled();
  heard = "Open Instagram";
  await speakerStops();
  expect(sent.map((s) => s.text)).toEqual(["Open Instagram"]);
});

it("discards the whole chain when cancelled while the second microphone session opens", async () => {
  let resolveStart;
  props = { ...props, stored: {} };
  await act(async () => renderer.update(<App {...props} />));
  nativeVoiceInput
    .mockResolvedValueOnce({ state: "listening", session: 12 })
    .mockResolvedValueOnce({ state: "done", text: "Open Instagram and" })
    .mockResolvedValueOnce({ state: "idle" })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    )
    .mockResolvedValueOnce({ state: "idle" });
  await act(async () => voice.startListen());
  let pending;
  await act(async () => {
    pending = voice.finishListen({ auto: true });
  });
  await act(async () => voice.cancelListen());
  await act(async () => {
    resolveStart({ state: "listening", session: 13 });
    await pending;
  });
  expect(sent).toEqual([]);
  expect(voice.voiceActive).toBe(false);
});

it("returns to idle and releases the session if Android keeps reporting processing", async () => {
  vi.useFakeTimers();
  props = { ...props, stored: {} };
  await act(async () => renderer.update(<App {...props} />));
  nativeVoiceInput
    .mockResolvedValueOnce({ state: "listening", session: 17 })
    .mockResolvedValue({ state: "processing", session: 17 });
  await act(async () => voice.startListen());
  await act(async () => {
    const finish = voice.finishListen();
    await vi.advanceTimersByTimeAsync(11000);
    await finish;
  });
  expect(nativeVoiceInput).toHaveBeenLastCalledWith("cancel", 17);
  expect(props.setStatus).toHaveBeenLastCalledWith("idle");
  expect(props.pushWarning).toHaveBeenCalledWith(expect.stringContaining("timed out"));
  expect(sent).toEqual([]);
});
