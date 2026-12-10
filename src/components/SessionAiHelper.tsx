import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { loadProgramOutline, type Lift, type ProgramOutlineRecord, type Unit } from "../lib/db";
import {
  askProgramCoach,
  parseQuickWorkoutLog,
  type ParsedWorkoutLog,
} from "../lib/aiCoachClient";

export type SessionAiTab = "log" | "qa";

type Props = {
  isOpen: boolean;
  initialTab?: SessionAiTab;
  onClose: () => void;
  lift: Lift;
  week: 1 | 2 | 3;
  unit: Unit;
  tm: number | null;
  plannedAmrapWeight: number | null;
  onApplyParsedLog: (parsed: { lift?: Lift; amrapReps?: number; note?: string }) => void;
};

const LIFT_LABELS: Record<Lift, string> = {
  bench: "Bench Press",
  squat: "Back Squat",
  deadlift: "Deadlift",
};

const QA_STARTERS = [
  "How many reps should I aim for on my AMRAP set today?",
  "What accessories go with today's lift?",
  "How does the 5/3/1 warmup work?",
];

/** Compact header button for opening grounded 5/3/1 Q&A in Session. */
export function SessionHelpTrigger({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1.5 min-h-[34px] rounded-full border border-v2-surface-800 bg-v2-surface-900 hover:bg-v2-surface-800 hover:border-v2-info-700 px-3 py-1 font-v2-heading text-[11px] font-semibold uppercase tracking-[0.14em] text-v2-ink-300 hover:text-v2-info-300 transition-colors"
      title="Ask 5/3/1 training & program questions"
    >
      <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-v2-info-950 text-v2-info-300 font-v2-mono text-[10px] font-bold">
        ?
      </span>
      <span>5/3/1 Help</span>
    </button>
  );
}

/** Compact pill placed right inside the AMRAP reps box for voice / quick-text set fill. */
export function AmrapVoiceTrigger({
  onClick,
  compact = false,
}: {
  onClick: () => void;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-full border border-v2-surface-700 bg-v2-surface-950/90 hover:bg-v2-surface-800 hover:border-v2-accent-600/60 font-v2-heading font-semibold uppercase tracking-[0.14em] text-v2-ink-300 hover:text-v2-ink-50 transition-colors ${
        compact ? "px-2.5 py-1 text-[10px]" : "px-3 py-1 text-[10px]"
      }`}
      title="Speak or type your AMRAP set to fill reps & notes"
    >
      <svg
        viewBox="0 0 24 24"
        className="w-3.5 h-3.5 text-v2-accent-400 shrink-0"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
        <line x1="12" x2="12" y1="19" y2="22" />
      </svg>
      <span>{compact ? "Voice" : "Voice / Quick Fill"}</span>
    </button>
  );
}

export default function SessionAiHelper({
  isOpen,
  initialTab = "log",
  onClose,
  lift,
  week,
  unit,
  tm,
  plannedAmrapWeight,
  onApplyParsedLog,
}: Props) {
  const [tab, setTab] = useState<SessionAiTab>(initialTab);

  // Quick-log / voice state
  const [logText, setLogText] = useState("");
  const [listening, setListening] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [parsedResult, setParsedResult] = useState<ParsedWorkoutLog | null>(null);
  const recognitionRef = useRef<any>(null);

  // Q&A state
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [qaReply, setQaReply] = useState<{
    question: string;
    answer: string;
    keyTakeaway: string;
    offTopic: boolean;
  } | null>(null);

  const [outline, setOutline] = useState<ProgramOutlineRecord | null>(null);
  const [quota, setQuota] = useState<{ remaining?: number; limit?: number }>({});
  const [error, setError] = useState<string | null>(null);

  const speechSupported =
    typeof window !== "undefined" &&
    Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);

  useEffect(() => {
    if (isOpen) {
      setTab(initialTab);
      setError(null);
    } else {
      try {
        recognitionRef.current?.stop?.();
      } catch {}
      setListening(false);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen || outline) return;
    loadProgramOutline()
      .then((rec) => setOutline(rec))
      .catch(() => {});
  }, [isOpen, outline]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop?.();
      } catch {}
    };
  }, []);

  const toggleVoice = () => {
    if (!speechSupported) return;
    if (listening) {
      try {
        recognitionRef.current?.stop?.();
      } catch {}
      setListening(false);
      return;
    }

    const SpeechRec =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) return;

    const recognition = new SpeechRec();
    recognition.lang = "en-US";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      setError(null);
      setListening(true);
    };
    recognition.onresult = (event: any) => {
      const transcript = event?.results?.[0]?.[0]?.transcript ?? "";
      if (transcript.trim()) {
        setLogText((prev) =>
          prev.trim() ? `${prev.trim()} ${transcript.trim()}` : transcript.trim()
        );
      }
    };
    recognition.onerror = () => {
      setListening(false);
      setError("Could not capture voice input. Check microphone permissions or type your set.");
    };
    recognition.onend = () => {
      setListening(false);
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch {
      setListening(false);
    }
  };

  const handleParseLog = async () => {
    if (!logText.trim() || parsing) return;
    setParsing(true);
    setError(null);
    try {
      const res = await parseQuickWorkoutLog({
        text: logText,
        currentLift: lift,
        currentWeek: week,
        unit,
        plannedAmrapWeight,
      });
      setParsedResult(res.parsed);
      setQuota({ remaining: res.remainingToday, limit: res.dailyLimit });
    } catch (err: any) {
      setError(err?.message ?? "Could not parse your set right now.");
    } finally {
      setParsing(false);
    }
  };

  const handleApplyParsed = () => {
    if (!parsedResult) return;
    onApplyParsedLog({
      ...(parsedResult.lift ? { lift: parsedResult.lift } : {}),
      ...(parsedResult.amrapReps !== null ? { amrapReps: parsedResult.amrapReps } : {}),
      ...(parsedResult.note ? { note: parsedResult.note } : {}),
    });
    setLogText("");
    setParsedResult(null);
    onClose();
  };

  const handleAskQuestion = async (starter?: string) => {
    const q = (starter ?? question).trim();
    if (!q || asking) return;
    setAsking(true);
    setError(null);
    try {
      const rawAcc =
        lift === "bench"
          ? outline?.benchAccessory
          : lift === "squat"
          ? outline?.squatAccessory
          : outline?.deadliftAccessory;
      const accessoriesForLift = (rawAcc ?? [])
        .map((a) => (a?.name ? `${a.name}${a.prescription ? ` (${a.prescription})` : ""}` : ""))
        .filter(Boolean);

      const res = await askProgramCoach({
        question: q,
        currentLift: lift,
        currentWeek: week,
        unit,
        tm,
        plannedAmrapWeight,
        accessoriesForLift,
        turfWarmup: outline?.turfWarmup ?? [],
      });
      setQaReply({
        question: q,
        ...res.reply,
      });
      setQuota({ remaining: res.remainingToday, limit: res.dailyLimit });
      if (!starter) setQuestion("");
    } catch (err: any) {
      setError(err?.message ?? "Could not answer that question right now.");
    } finally {
      setAsking(false);
    }
  };

  if (!isOpen || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[75] flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-0 sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Session Assistant"
    >
      <div
        className="w-full sm:max-w-lg rounded-t-v2-xl sm:rounded-v2-xl border border-v2-surface-800 bg-v2-surface-950 shadow-v2-elev-2 overflow-hidden max-h-[88vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-v2-surface-800 bg-v2-surface-900">
          <div className="inline-flex rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 p-0.5 gap-0.5">
            <button
              type="button"
              onClick={() => {
                setTab("log");
                setError(null);
              }}
              className={`rounded-v2-sm px-3 py-1 font-v2-heading text-v2-xs uppercase tracking-[0.14em] transition-colors ${
                tab === "log"
                  ? "bg-v2-accent-700 text-v2-ink-50 font-semibold"
                  : "text-v2-ink-400 hover:text-v2-ink-200"
              }`}
            >
              Voice / Quick Fill
            </button>
            <button
              type="button"
              onClick={() => {
                setTab("qa");
                setError(null);
              }}
              className={`rounded-v2-sm px-3 py-1 font-v2-heading text-v2-xs uppercase tracking-[0.14em] transition-colors ${
                tab === "qa"
                  ? "bg-v2-info-600 text-v2-ink-50 font-semibold"
                  : "text-v2-ink-400 hover:text-v2-ink-200"
              }`}
            >
              5/3/1 Help
            </button>
          </div>

          <div className="flex items-center gap-2">
            {typeof quota.remaining === "number" && typeof quota.limit === "number" && (
              <span className="font-v2-mono text-[10px] text-v2-ink-500">
                {quota.remaining}/{quota.limit}
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-950 px-2.5 py-1 font-v2-heading text-v2-xs uppercase tracking-[0.14em] text-v2-ink-300 hover:bg-v2-surface-800 hover:text-v2-ink-50"
            >
              Close
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-4 space-y-3 overflow-y-auto">
          {error && (
            <div className="rounded-v2-sm border border-v2-danger-600/50 bg-v2-danger-600/10 px-3 py-2 font-v2-body text-v2-xs text-v2-danger-300">
              {error}
            </div>
          )}

          {tab === "log" ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="font-v2-body text-v2-xs text-v2-ink-400">
                  Speak or type your AMRAP set ({LIFT_LABELS[lift]} · Week {week}) to pre-fill reps
                  &amp; notes.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  maxLength={240}
                  value={logText}
                  onChange={(e) => setLogText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleParseLog();
                    }
                  }}
                  placeholder={`e.g., Hit ${plannedAmrapWeight || 185} for 7, felt fast`}
                  className="flex-1 min-w-[180px] rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 py-2 font-v2-body text-v2-sm text-v2-ink-100 placeholder:text-v2-ink-500 focus:border-v2-accent-500 focus:outline-none"
                  disabled={parsing}
                />
                {speechSupported && (
                  <button
                    type="button"
                    onClick={toggleVoice}
                    disabled={parsing}
                    className={`rounded-v2-sm border px-3 py-2 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] ${
                      listening
                        ? "border-v2-danger-500 bg-v2-danger-600/20 text-v2-danger-200 animate-pulse"
                        : "border-v2-surface-700 bg-v2-surface-900 text-v2-ink-200 hover:bg-v2-surface-800"
                    }`}
                  >
                    {listening ? "Stop" : "Mic"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleParseLog()}
                  disabled={parsing || !logText.trim()}
                  className="rounded-v2-sm bg-v2-accent-700 px-4 py-2 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-ink-50 hover:bg-v2-accent-600 disabled:opacity-50"
                >
                  {parsing ? "Parsing…" : "Parse"}
                </button>
              </div>

              {parsedResult && (
                <div className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 p-3 space-y-2.5">
                  <div className="font-v2-body text-v2-xs text-v2-ink-200">
                    {parsedResult.summary}
                  </div>
                  <div className="flex flex-wrap gap-2 font-v2-mono text-v2-xs text-v2-ink-300">
                    {parsedResult.lift && (
                      <span className="rounded bg-v2-surface-800 px-2 py-0.5">
                        {LIFT_LABELS[parsedResult.lift]}
                      </span>
                    )}
                    {parsedResult.amrapReps !== null && (
                      <span className="rounded bg-v2-surface-800 px-2 py-0.5 text-v2-ink-50 font-semibold">
                        {parsedResult.amrapReps} reps
                      </span>
                    )}
                    {parsedResult.note && (
                      <span className="rounded bg-v2-surface-800 px-2 py-0.5">
                        “{parsedResult.note}”
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handleApplyParsed}
                    className="w-full rounded-v2-sm bg-v2-success-600 px-3 py-2 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-white hover:bg-v2-success-500 transition-colors"
                  >
                    Apply To Set &amp; Close
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-1.5">
                {QA_STARTERS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => void handleAskQuestion(q)}
                    disabled={asking}
                    className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 px-2.5 py-1 font-v2-body text-[11px] text-v2-ink-300 hover:border-v2-info-500/60 hover:text-v2-ink-100 disabled:opacity-50 text-left"
                  >
                    {q}
                  </button>
                ))}
              </div>
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAskQuestion();
                }}
              >
                <input
                  type="text"
                  maxLength={240}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="Ask about 5/3/1 reps, warmups, accessories, or TM..."
                  className="flex-1 rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 py-2 font-v2-body text-v2-sm text-v2-ink-100 placeholder:text-v2-ink-500 focus:border-v2-info-500 focus:outline-none"
                  disabled={asking}
                />
                <button
                  type="submit"
                  disabled={asking || !question.trim()}
                  className="rounded-v2-sm bg-v2-info-600 px-4 py-2 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-white hover:bg-v2-info-500 disabled:opacity-50"
                >
                  {asking ? "Thinking…" : "Ask"}
                </button>
              </form>

              {qaReply && (
                <div className="rounded-v2-sm border border-v2-surface-800 bg-v2-surface-900 p-3 space-y-2">
                  <div className="font-v2-heading text-[11px] uppercase tracking-[0.14em] text-v2-info-300">
                    {qaReply.question}
                  </div>
                  <p className="font-v2-body text-v2-sm text-v2-ink-100 leading-relaxed">
                    {qaReply.answer}
                  </p>
                  {qaReply.keyTakeaway && (
                    <div className="font-v2-body text-v2-xs text-v2-success-300">
                      <strong>Takeaway:</strong> {qaReply.keyTakeaway}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
