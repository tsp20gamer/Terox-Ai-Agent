import { useState } from "react";
import Icon from "./Icon";
import { requestCommandOverlayPermission } from "../brain/platform/commandOverlay";
import "./command-steps.css";

const STATES = {
  queued: ["To do", "clock"],
  running: ["In progress", "activity"],
  waiting_for_approval: ["Confirm first", "shield"],
  completed: ["Done", "check"],
  failed: ["Failed", "alert"],
  stopped: ["Stopped", "stop"],
  unconfirmed: ["Unconfirmed", "alert"],
  not_run: ["Skipped", "minus"],
};

const APP_NAMES = {
  instagram: "Instagram",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  sms: "SMS",
};

export default function CommandSteps({ rows, labels, draft, needsOverlayPermission, onClose }) {
  // A later message in the same chain must never inherit another recipient's draft.
  const [entry, setEntry] = useState(null);
  const text = entry && entry.draft === draft ? entry.value : "";
  const [permissionError, setPermissionError] = useState(false);
  const currentDraftId = draft?.stepId ?? (draft?.recipient
    ? rows.find((row) => row.tool === "send_message" && row.state === "queued")?.id
    : null);
  const done = rows.filter((row) => row.state === "completed").length;
  return (
    <section className="command-steps" aria-label="Command progress">
      <header>
        <span className="command-steps-mark">
          <Icon name="activity" size={17} />
        </span>
        <h2>Command steps{rows.length > 1 && <small> · {done}/{rows.length} done</small>}</h2>
        {!draft && (
          <button
            type="button"
            className="command-steps-close"
            onClick={onClose}
            aria-label="Close command steps"
          >
            <Icon name="close" size={19} />
          </button>
        )}
      </header>
      <ol className="command-steps-list" aria-live="polite" aria-relevant="additions text">
        {rows.map((row) => {
          const [state, icon] =
            row.id === currentDraftId
              ? [draft?.recipient ? "Needs message" : "Needs input", "message"]
              : (STATES[row.state] ?? STATES.unconfirmed);
          const name = labels?.[row.id] ?? row.title;
          return (
            <li key={row.id} className={`command-step command-step--${row.state}`}>
              <span className="command-step-icon">
                <Icon name={icon} size={17} />
              </span>
              <span className="command-step-name">
                {name.charAt(0).toUpperCase() + name.slice(1)}
              </span>
              <span className="command-step-state">{state}</span>
            </li>
          );
        })}
      </ol>
      {needsOverlayPermission && (
        <button
          className="command-steps-permission"
          type="button"
          onClick={() => {
            setPermissionError(false);
            void requestCommandOverlayPermission().catch(() => setPermissionError(true));
          }}
        >
          {permissionError ? "Retry opening Android settings" : "Allow checklist over other apps"}
        </button>
      )}
      {draft?.question && (
        <form className="command-steps-draft" onSubmit={(event) => {
          event.preventDefault();
          if (text.trim()) draft.finish(text);
        }}>
          <label htmlFor={draft.allowText === false ? undefined : "command-answer"}>{draft.question}</label>
          {draft.options?.length > 0 && (
            <ul className="command-steps-options">
              {draft.options.map((option) => (
                <li key={option.value}>
                  <button type="button" onClick={() => draft.finish(option.value)}>
                    {option.label}
                    {option.detail && <small>{option.detail}</small>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {draft.allowText !== false && (
            <input
              id="command-answer"
              maxLength={150}
              placeholder={draft.placeholder || "Type your answer"}
              value={text}
              onChange={(event) => setEntry({ draft, value: event.target.value })}
            />
          )}
          <div>
            <button type="button" onClick={() => draft.finish(null)}>Cancel</button>
            {draft.allowText !== false && <button type="submit" disabled={!text.trim()}>Continue</button>}
          </div>
        </form>
      )}
      {draft?.recipient && (
        <form
          className="command-steps-draft"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim()) draft.finish(text);
          }}
        >
          <label htmlFor="command-message-text">
            Message to {draft.recipient} · {APP_NAMES[draft.app] || draft.app}
          </label>
          <textarea
            id="command-message-text"
            rows={2}
            maxLength={2000}
            placeholder="Type your message"
            value={text}
            onChange={(event) => setEntry({ draft, value: event.target.value })}
          />
          <div>
            <button type="button" onClick={() => draft.finish(null)}>
              Skip
            </button>
            <button type="submit" disabled={!text.trim()}>
              Review message
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
