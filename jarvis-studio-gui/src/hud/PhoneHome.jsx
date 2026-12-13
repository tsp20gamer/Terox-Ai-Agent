import { useEffect, useRef, useState } from "react";
import Icon from "../components/Icon";
import Sheet from "../components/Sheet";
import VoiceParticles from "./VoiceParticles";
import ResponseRenderer from "../components/ResponseRenderer";
import { stripMarkdownForSpeech } from "../brain/formatting";
import { greeting, runRoutine, weatherLine } from "./homeData";
import "../components/mobile-app-bar.css";
import "./phone-home.css";

const plain = (text) =>
  stripMarkdownForSpeech(text || "")
    .replace(/\s+/g, " ")
    .trim();

// Ones that run at once with no AI model, no key and no app control (directCommands.ts),
// so a first tap works on a fresh install.
const STARTERS = [
  { text: "Turn on the flashlight", label: "Flashlight", detail: "Turn on", icon: "flashlight" },
  { text: "Set a timer for 5 minutes", label: "Timer", detail: "5 minutes", icon: "timer" },
  { text: "Open YouTube", label: "YouTube", detail: "Open app", icon: "play" },
];

const BUSY_LINE = {
  listening: "Listening…",
  thinking: "Thinking…",
  working: "Working on it…",
  speaking: "Speaking…",
};

function VoiceCard({ status, activeGoal, onListen, onStop, paused, voiceActive }) {
  const listening = status === "listening";
  const wake = listening && !voiceActive;
  const busy = status !== "idle" && !listening;
  const label = wake ? "Cancel" : listening ? "Send now" : busy ? "Stop" : "Tap to speak";
  return (
    <div className="ph-voice" data-status={status}>
      <button
        type="button"
        className="ph-orb-button"
        aria-label={label}
        onClick={busy || wake ? onStop : onListen}
      >
        <VoiceParticles status={status} paused={paused} />
        <span className="ph-orb-mic">
          <Icon
            name={wake ? "close" : busy ? "stop" : listening ? "send" : "mic"}
            size={34}
            strokeWidth={1.55}
          />
        </span>
        <span className="ph-orb-caption">{label}</span>
      </button>
      {listening && !wake && (
        <button type="button" className="voice-cancel" onClick={onStop}>
          Cancel
        </button>
      )}
      {activeGoal && status === "working" && <p>{activeGoal}</p>}
    </div>
  );
}

export function PhoneNavigation({ onHome, onChat, onSettings }) {
  const destinations = [
    ["Home", "home", onHome],
    ["Chat", "talk", onChat],
    ["Settings", "settings", onSettings],
  ];
  return (
    <nav className="ph-nav" aria-label="App navigation">
      {destinations.map(([label, icon, open]) => (
        <button
          type="button"
          key={label}
          onClick={open}
          aria-current={label === "Home" ? "page" : undefined}
        >
          <span className="ph-nav-icon">
            <Icon name={icon} size={21} strokeWidth={1.7} />
          </span>
          <span>{label}</span>
        </button>
      ))}
    </nav>
  );
}

/** What was asked here since this screen opened (or since Clear), each request with its
 *  answer once there is one. Only the latest used to show, so a follow-up made the photo
 *  it was about vanish (2026-11-30). A chat restored at launch, a new chat or a reset
 *  replaces the whole list (its first message changes); a request only appends to it (its
 *  message and the reply, two at most). So home opens on the greeting, not on yesterday's
 *  answer. Status can't mark the start: an instant command answers without it ever
 *  leaving idle. */
function useThread(messages, chatOpen) {
  const [seen, setSeen] = useState({ first: messages[0], since: messages.length });
  let { since } = seen;
  if (chatOpen && (seen.since !== messages.length || messages[0] !== seen.first)) {
    since = messages.length;
    setSeen({ first: messages[0], since });
  } else if (messages[0] !== seen.first) {
    // A first request into an empty chat, not a saved one-exchange chat restored at launch:
    // restored messages arrive finalized (useChatActivity.restore), a new request doesn't.
    const appended = seen.first === undefined && messages.length <= 2 && !messages[0]?.finalized;
    since = appended ? 0 : messages.length;
    setSeen({ first: messages[0], since });
  }
  const clear = () => setSeen({ first: messages[0], since: messages.length });
  const thread = [];
  for (const m of messages.slice(since)) {
    if (m.role === "user") thread.push({ q: m, a: null });
    else if (m.role === "jarvis" && thread.length) thread[thread.length - 1].a = m;
  }
  return { thread, clear };
}

function LatestReply({
  turn,
  status,
  activeGoal,
  runAction,
  onOpenChat,
  onClear,
  end,
  showPending = true,
}) {
  const { q, a: answer } = turn;
  const said = answer ? plain(answer.text) : "";
  const size = said.length <= 80 ? "short" : said.length <= 220 ? "medium" : "long";
  return (
    <>
      <p className="ph-q">{plain(q.text)}</p>
      {answer && (said || answer.actions?.length) ? (
        <div className={`ph-a ph-a--${size}`} aria-live="polite">
          <ResponseRenderer text={answer.text} actions={answer.actions} runAction={runAction} />
        </div>
      ) : showPending ? (
        <p className="ph-wait" role="status">
          {(status === "working" && activeGoal) || BUSY_LINE[status] || "Thinking…"}
        </p>
      ) : null}
      {answer && status === "idle" && (
        <div className="ph-after">
          <button type="button" onClick={onOpenChat}>
            Open chat
          </button>
          <button type="button" onClick={onClear}>
            Clear
          </button>
        </div>
      )}
      <span ref={end} aria-hidden="true" />
    </>
  );
}

export default function PhoneHome({
  status,
  messages = [],
  weather,
  schedule,
  toFix = [],
  routines = [],
  onAsk,
  onSend,
  runAction,
  onOpenChat,
  onOpenIdeas,
  onListen,
  voiceActive,
  onStop,
  localOnly,
  showStatus,
  agentRow,
  activeGoal,
  paused,
  chatOpen,
}) {
  const { thread, clear } = useThread(messages, chatOpen);
  const end = useRef(null);
  const latest = thread[thread.length - 1];
  const showAnswerPage =
    !localOnly && latest && !voiceActive && status !== "listening" && !latest.q.spoken;
  // Typed turns follow the answer. Voice updates stay in the Home dashboard.
  useEffect(() => {
    if (showAnswerPage) end.current?.scrollIntoView?.({ block: "end", behavior: "smooth" });
  }, [showAnswerPage, thread.length, latest?.a]);

  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const refresh = () => setNow(new Date());
    const timer = setInterval(refresh, 60000);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  if (showAnswerPage) {
    return (
      <section className="ph ph--answer" aria-label="TEROX">
        {thread.slice(0, -1).map(({ q, a }, i) => (
          <div key={q.id ?? i} className="ph-earlier">
            <p className="ph-q">{plain(q.text)}</p>
            {a && (
              <div className="ph-a ph-a--earlier">
                <ResponseRenderer text={a.text} actions={a.actions} runAction={runAction} />
              </div>
            )}
          </div>
        ))}
        <LatestReply
          turn={latest}
          status={status}
          activeGoal={activeGoal}
          runAction={runAction}
          onOpenChat={onOpenChat}
          onClear={clear}
          end={end}
        />
      </section>
    );
  }

  const next = (schedule || []).find((it) => it.now) || (schedule || []).find((it) => !it.done);
  const tries = [
    ...(localOnly ? [] : routines.slice(0, 2)).map((r) => ({
      text: r.name,
      label: r.name.charAt(0).toUpperCase() + r.name.slice(1),
      detail: "Run routine",
      icon: "play",
      run: () => runRoutine(runAction, onSend, r.name),
    })),
    ...STARTERS.map((s) => ({ ...s, run: () => onAsk(s.text) })),
  ].slice(0, 3);

  const forecast = weatherLine(weather);
  return (
    <section className="ph ph--dashboard" aria-label="TEROX">
      <div className="ph-intro">
        <time dateTime={now.toISOString()} className="ph-context">
          {now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}
        </time>
        <h1 aria-live="polite" className="ph-hello">
          {BUSY_LINE[status] || (
            <>
              {greeting(now.getHours())}
              <span>.</span>
            </>
          )}
        </h1>
        {forecast && <p className="ph-brief">{forecast}</p>}
      </div>
      {onListen && (
        <VoiceCard
          status={status}
          activeGoal={activeGoal}
          onListen={onListen}
          onStop={onStop}
          paused={paused}
          voiceActive={voiceActive}
        />
      )}
      {latest && (latest.q.spoken || localOnly) && status !== "listening" && (
        <div className="ph-voice-result">
          <LatestReply
            turn={latest}
            status={status}
            activeGoal={activeGoal}
            runAction={runAction}
            onOpenChat={onOpenChat}
            onClear={clear}
            showPending={false}
          />
        </div>
      )}
      {localOnly && showStatus && (
        <span className="ph-local">
          <Icon name="lock" size={13} /> On-device commands
        </span>
      )}
      {agentRow}
      {status === "idle" && (
        <div className="ph-actions">
          <div className="ph-actions-header">
            <h2>Quick actions</h2>
            {onOpenIdeas && (
              <button type="button" onClick={onOpenIdeas}>
                More <Icon name="chevronRight" size={15} />
              </button>
            )}
          </div>
          <ul className="ph-try" aria-label="Quick actions">
            {tries.map((t) => (
              <li key={t.text}>
                <button type="button" onClick={t.run} aria-label={t.text}>
                  <span className={`ph-action-icon ph-action-icon--${t.icon}`}>
                    <Icon name={t.icon} size={20} strokeWidth={1.8} />
                  </span>
                  <strong>{t.label}</strong>
                  <small>{t.detail}</small>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {status === "idle" && (toFix.length > 0 || next) && (
        <div className="ph-notes">
          {toFix.map((r) => (
            <button
              key={r.label}
              type="button"
              className="ph-note ph-note--fix"
              onClick={r.onClick}
            >
              <span className="ph-note-dot" aria-hidden="true" />
              <span className="ph-note-text">{r.need || `${r.label}: ${r.value}`}</span>
              <span className="ph-note-go">{r.go || "Fix"}</span>
            </button>
          ))}
          {next && (
            <p className="ph-note">
              <Icon name="calendar" size={16} />
              <span className="ph-note-text">
                {next.task}
                {next.time ? `, ${next.time}` : ""}
              </span>
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/* The one bar to type or talk. The orb is the talk button (tap again to send now); it
   becomes Send once something is typed, and Stop while TEROX is busy. The + holds what
   goes with a request (a photo, a web search) and the routines, one tap to run. */
export function Composer({
  Core,
  rgb,
  paused,
  status,
  busy,
  wakeOn,
  placeholder,
  onSend,
  onWarm,
  onListen,
  onStop,
  more,
  useMicButton = false,
}) {
  const [text, setText] = useState("");
  const [menu, setMenu] = useState(false);
  const [page, setPage] = useState(null); // null: the menu itself; "routines"
  const closeMenu = () => {
    setMenu(false);
    setPage(null);
  };
  const fileRef = useRef(null);
  const typed = Boolean(text.trim());
  const submit = (e) => {
    e.preventDefault();
    if (!typed || busy || status === "listening") return;
    onSend(text.trim());
    setText("");
  };
  const pickPhoto = (e) => {
    const file = e.target.files?.[0];
    if (file) more.onPhoto(file, text.trim());
    setText("");
    e.target.value = ""; // the same photo can be picked again
  };
  // Every row closes the menu first, so what it starts is what you see.
  const then = (run) => () => {
    closeMenu();
    run();
  };
  const choosePhoto = () => {
    closeMenu();
    fileRef.current?.click();
  };
  // The bar names the state only where nothing else on screen does: the answer area says
  // Thinking… for a request asked here; a phone task started elsewhere has no such line.
  const hint =
    status === "listening"
      ? BUSY_LINE.listening
      : busy && status === "idle"
        ? BUSY_LINE.working
        : more?.searchNext
          ? "Search the web for…"
          : placeholder || (wakeOn ? "Ask, or say “Hey Jarvis”" : "Ask TEROX");
  return (
    <div className={`ph-bar ph-bar--${busy && status === "idle" ? "working" : status}`}>
      <span className="ph-glow" aria-hidden="true" />
      <form className="ph-field" onSubmit={submit}>
        {more && (
          <button
            type="button"
            className="ph-more"
            aria-label="More: photo or file, web search, routines"
            aria-haspopup="dialog"
            aria-expanded={menu}
            onClick={() => setMenu(true)}
          >
            <Icon name="plus" size={22} strokeWidth={1.8} />
          </button>
        )}
        {more?.searchNext && (
          <button
            type="button"
            className="ph-chip"
            aria-label="Web search on for the next request. Turn it off"
            onClick={() => more.onSearchNext(false)}
          >
            <Icon name="globe" size={15} />
            Web
            <Icon name="close" size={13} />
          </button>
        )}
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={onWarm}
          placeholder={hint}
          aria-label="Ask TEROX"
          enterKeyHint="send"
        />
        {typed && !busy && status !== "listening" ? (
          <button type="submit" className="ph-go ph-go--send" aria-label="Send">
            <Icon name="arrowUp" size={22} strokeWidth={2} />
          </button>
        ) : busy ? (
          <button type="button" className="ph-go ph-go--stop" onClick={onStop} aria-label="Stop">
            <Icon name="stop" size={18} strokeWidth={2} />
          </button>
        ) : useMicButton ? (
          <button
            type="button"
            className="ph-go ph-go--mic"
            aria-label={status === "listening" ? "Send now" : "Talk"}
            onClick={onListen}
          >
            <Icon name={status === "listening" ? "stop" : "mic"} size={20} strokeWidth={1.8} />
          </button>
        ) : (
          <span className="ph-go ph-go--orb">
            <Core
              status={status}
              rgb={rgb}
              paused={paused}
              onClick={onListen}
              label={status === "listening" ? "Send now" : "Talk"}
            />
          </span>
        )}
      </form>
      {more && (
        <>
          {/* Any file: sendUpload sorts it (Android reports .md as octet-stream). */}
          <input ref={fileRef} type="file" onChange={pickPhoto} hidden />
          <Sheet
            open={menu}
            title="More"
            onClose={closeMenu}
            onBack={page ? () => setPage(null) : undefined}
            backLabel="Routines"
            className="mobile-tools-sheet"
          >
            {page === "routines" ? (
              <nav className="mobile-tools-list" aria-label="Run a routine">
                {more.routines.map((r) => (
                  <button
                    key={r.name}
                    type="button"
                    className="mobile-tools-item"
                    disabled={busy}
                    onClick={then(() => more.runRoutine(r.name))}
                  >
                    <Icon name="play" size={20} />
                    <span className="mobile-tools-item__text">
                      <span>{r.name.charAt(0).toUpperCase() + r.name.slice(1)}</span>
                      <small>Run it now</small>
                    </span>
                  </button>
                ))}
                <button
                  type="button"
                  className="mobile-tools-item"
                  onClick={then(more.onOpenIdeas)}
                >
                  <Icon name={more.routines.length ? "edit" : "plus"} size={20} />
                  <span className="mobile-tools-item__text">
                    <span>{more.routines.length ? "Edit routines" : "Make a routine"}</span>
                    <small>In Ideas</small>
                  </span>
                  <Icon name="chevronRight" size={15} />
                </button>
              </nav>
            ) : (
              <nav className="mobile-tools-list" aria-label="More for this request">
                <button
                  type="button"
                  className="mobile-tools-item"
                  disabled={busy}
                  onClick={choosePhoto}
                >
                  <Icon name="image" size={20} />
                  <span className="mobile-tools-item__text">
                    <span>Ask about a photo or file</span>
                    <small>
                      {typed ? `With “${text.trim()}”` : "A photo, a PDF, or a text file"}
                    </small>
                  </span>
                  <Icon name="chevronRight" size={15} />
                </button>
                <button
                  type="button"
                  className="mobile-tools-item"
                  role="switch"
                  aria-checked={Boolean(more.searchNext)}
                  onClick={then(() => more.onSearchNext(!more.searchNext))}
                >
                  <Icon name="globe" size={20} />
                  <span className="mobile-tools-item__text">
                    <span>Search the web</span>
                    <small>For your next request, then it turns off</small>
                  </span>
                  <span className="mobile-tools-switch" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="mobile-tools-item"
                  onClick={() => setPage("routines")}
                >
                  <Icon name="play" size={20} />
                  <span className="mobile-tools-item__text">
                    <span>Routines</span>
                    <small>
                      {more.routines.length
                        ? `${more.routines.length} saved, one tap to run`
                        : "None yet"}
                    </small>
                  </span>
                  <Icon name="chevronRight" size={15} />
                </button>
              </nav>
            )}
          </Sheet>
        </>
      )}
    </div>
  );
}
