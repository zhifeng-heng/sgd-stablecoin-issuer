import { useEffect, useRef, useState } from "react";
import { RESET_URL, resetDemo } from "../api";
import { adoptDemoPartner } from "../demoData";
import { forgetRunData } from "../session";
import { Icon } from "./Glyphs";

/**
 * Empties the whole local demo and starts it clean. Only on a local `npm run demo` running its own
 * chain; anywhere else this renders nothing. It asks first, saying exactly what goes and what stays.
 */
export function ResetData() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [phase, setPhase] = useState<"ask" | "working" | "failed">("ask");
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  // Most demos want something on screen straight away, so demo data is the default.
  const [withData, setWithData] = useState(true);

  useEffect(() => {
    if (phase !== "working") return;
    const began = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - began) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, [phase]);

  if (!RESET_URL) return null;

  const open = () => {
    setPhase("ask");
    setError(null);
    dialog.current?.showModal();
  };
  const run = async () => {
    setPhase("working");
    setElapsed(0);
    try {
      const partner = await resetDemo({ demoData: withData });
      forgetRunData();
      if (partner) adoptDemoPartner(partner);
      // A tracker for a flow that no longer exists has nothing to show: land on the guided demo.
      if (window.location.pathname.startsWith("/flows/")) window.location.assign("/demo");
      else window.location.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("failed");
    }
  };

  return (
    <>
      <button type="button" className="btn tiny reset-open" onClick={open} title="Empty every account, payment and coin, and start clean">
        <Icon name="trash" size={15} />
        Reset data
      </button>
      <dialog
        ref={dialog}
        className="reset-dialog"
        onCancel={(e) => {
          if (phase === "working") e.preventDefault();
        }}
        aria-labelledby="reset-title"
      >
        {phase === "working" ? (
          <div className="reset-working" role="status">
            <span className="reset-spinner" aria-hidden="true" />
            <h2 id="reset-title">{withData ? "Starting over with demo data…" : "Starting from zero…"}</h2>
            <p>
              Clearing the bank, the issuer's records and every coin, then starting it all up again
              {withData ? ", and running a demo partner's first payments" : ""}.
            </p>
            <p className="reset-clock mono">{elapsed} s</p>
          </div>
        ) : (
          <>
            <header className="reset-head">
              <span className="reset-icon" aria-hidden="true">
                <Icon name="trash" size={18} />
              </span>
              <div>
                <h2 id="reset-title">Reset all demo data?</h2>
                <p className="reset-lead">Clears everything done in the demo, then starts again the way you choose below.</p>
              </div>
            </header>

            <section className="reset-group gone" aria-labelledby="reset-gone">
              <h3 id="reset-gone">Cleared</h3>
              <ul>
                <li>
                  <Icon name="user" size={14} />
                  Customers and partners, with their access keys
                </li>
                <li>
                  <Icon name="bank" size={14} />
                  Bank accounts and payments
                </li>
                <li>
                  <Icon name="cube" size={14} />
                  Every coin issued
                </li>
                <li>
                  <Icon name="book" size={14} />
                  Approvals and activity history
                </li>
              </ul>
            </section>

            <section className="reset-group kept" aria-labelledby="reset-kept">
              <h3 id="reset-kept">Kept</h3>
              <ul>
                <li>
                  <Icon name="check" size={12} />
                  Officer and admin sign-ins
                </li>
                <li>
                  <Icon name="check" size={12} />
                  Sanctions list
                </li>
                <li>
                  <Icon name="check" size={12} />
                  Light or dark display
                </li>
              </ul>
            </section>

            <fieldset className="reset-choice">
              <legend>Start again</legend>
              <label className={withData ? "on" : ""}>
                <input type="radio" name="reset-start" checked={withData} onChange={() => setWithData(true)} />
                <span>
                  <b>With demo data</b>
                  <small>A demo partner with four real payments, one waiting for your approval. About 30 seconds.</small>
                </span>
              </label>
              <label className={withData ? "" : "on"}>
                <input type="radio" name="reset-start" checked={!withData} onChange={() => setWithData(false)} />
                <span>
                  <b>Empty</b>
                  <small>Nothing at all, ready for a story from the very start. About 15 seconds.</small>
                </span>
              </label>
            </fieldset>

            {error && (
              <p className="reset-error" role="alert">
                <Icon name="stop" size={15} />
                {error}
              </p>
            )}
            <div className="reset-actions">
              <button type="button" className="btn ghost" onClick={() => dialog.current?.close()}>
                Cancel
              </button>
              <button type="button" className="btn danger" onClick={() => void run()}>
                <Icon name="trash" size={15} />
                {phase === "failed" ? "Try again" : "Reset everything"}
              </button>
            </div>
          </>
        )}
      </dialog>
    </>
  );
}
