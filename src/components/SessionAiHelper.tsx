import React, { useEffect, useRef, useState } from "react";
import { loadProgramOutline, type Lift, type ProgramOutlineRecord, type Unit } from "../lib/db";
import {
  askProgramCoach,
  parseQuickWorkoutLog,
  type ParsedWorkoutLog,
} from "../lib/aiCoachClient";

type Props = {
  lift: Lift;
  week: 1 | 2 | 3;
  unit: Unit;
  tm: number | null;
  plannedAmrapWeight: number | null;
  onApplyParsedLog: (parsed: { lift?: Lift; amrapReps?: number; note?: string }) => void;
};

type Tab = "log" | "qa";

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

export default function SessionAiHelper({
  lift,
  week,
  unit,
  tm,
  plannedAmrapWeight,
  onApplyParsedLog,
}: Props) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("log");

  // Quick-log / voice state
  const [logText, setLogText] = useState("");
  const [listening, setListening] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [parsedResult, setParsedResult] = useState<ParsedWorkoutLog | null>(null);
  const [appliedNotice, setAppliedNotice] = useState(false);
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
    if (!open || outline) return;
    loadProgramOutline()
      .then((rec) => setOutline(rec))
      .catch(() => {});
  }, [open, outline]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop?.();
      } catch {
        // ignore
      }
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
        setLogText((prev) => (prev.trim() ? `${prev.trim()} ${transcript.trim()}` : transcript.trim()));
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
    setAppliedNotice(false);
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
    setAppliedNotice(true);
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

  return (
    <div className="rounded-v2-lg border border-v2-surface-800 bg-v2-surface-900 overflow-hidden shadow-v2-elev-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-v2-surface-800/40 transition-colors"
      >
        <div className="flex items-center gap-2.5 flex-wrap">
          <span className="inline-block h-2 w-2 rounded-full bg-v2-accent-500" />
          <span className="font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.2em] text-v2-ink-100">
            AI Weight-Room Helper
          </span>
          <span className="font-v2-body text-v2-xs text-v2-ink-400">
            Voice / Quick Log &amp; 5/3/1 Q&amp;A
          </span>
        </div>
        <span className="font-v2-heading text-v2-xs uppercase tracking-[0.16em] text-v2-info-300">
          {open ? "Hide" : "Open"}
        </span>
      </button>

      {open && (
        <div className="border-t border-v2-surface-800 p-4 space-y-3 bg-v2-surface-950/50">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 p-0.5 gap-0.5">
              <button
                type="button"
                onClick={() => {
                  setTab("log");
                  setError(null);
                }}
                className={`rounded-v2-sm px-3 py-1 font-v2-heading text-v2-xs uppercase tracking-[0.14em] ${
                  tab === "log"
                    ? "bg-v2-accent-700 text-v2-ink-50 font-semibold"
                    : "text-v2-ink-400 hover:text-v2-ink-200"
                }`}
              >
                Quick / Voice Log
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab("qa");
                  setError(null);
                }}
                className={`rounded-v2-sm px-3 py-1 font-v2-heading text-v2-xs uppercase tracking-[0.14em] ${
                  tab === "qa"
                    ? "bg-v2-info-600 text-v2-ink-50 font-semibold"
                    : "text-v2-ink-400 hover:text-v2-ink-200"
                }`}
              >
                Ask 5/3/1 Coach
              </button>
            </div>

            {typeof quota.remaining === "number" && typeof quota.limit === "number" && (
              <span className="font-v2-mono text-[10px] text-v2-ink-500">
                {quota.remaining}/{quota.limit} left today
              </span>
            )}
          </div>

          {error && (
            <div className="rounded-v2-sm border border-v2-danger-600/50 bg-v2-danger-600/10 px-3 py-2 font-v2-body text-v2-xs text-v2-danger-300">
              {error}
            </div>
          )}

          {tab === "log" ? (
            <div className="space-y-3">
              <p className="font-v2-body text-v2-xs text-v2-ink-400">
                Say or type your top AMRAP set — AI will pre-fill the session form for you to review
                before saving.
              </p>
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
                  placeholder={`e.g., Hit ${plannedAmrapWeight || 185} for 7 on ${lift}, felt strong`}
                  className="flex-1 min-w-[200px] rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 py-2 font-v2-body text-v2-sm text-v2-ink-100 placeholder:text-v2-ink-500 focus:border-v2-accent-500 focus:outline-none"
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
                    {listening ? "Stop Mic" : "Mic"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleParseLog()}
                  disabled={parsing || !logText.trim()}
                  className="rounded-v2-sm bg-v2-accent-700 px-4 py-2 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-ink-50 hover:bg-v2-accent-600 disabled:opacity-50"
                >
                  {parsing ? "Parsing..." : "Parse Set"}
                </button>
              </div>

              {parsedResult && (
                <div className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 p-3 space-y-2">
                  <div className="font-v2-body text-v2-xs text-v2-ink-200">
                    {parsedResult.summary}
                  </div>
                  <div className="flex flex-wrap gap-2 font-v2-mono text-v2-xs text-v2-ink-300">
                    {parsedResult.lift && (
                      <span className="rounded bg-v2-surface-800 px-2 py-0.5">
                        Lift: {LIFT_LABELS[parsedResult.lift]}
                      </span>
                    )}
                    {parsedResult.amrapReps !== null && (
                      <span className="rounded bg-v2-surface-800 px-2 py-0.5">
                        AMRAP Reps: {parsedResult.amrapReps}
                      </span>
                    )}
                    {parsedResult.note && (
                      <span className="rounded bg-v2-surface-800 px-2 py-0.5">
                        Note: {parsedResult.note}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={handleApplyParsed}
                      className="rounded-v2-sm bg-v2-success-700 px-3 py-1 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-ink-50 hover:bg-v2-success-600"
                    >
                      Apply To Form
                    </button>
                    {appliedNotice && (
                      <span className="font-v2-body text-v2-xs text-v2-success-300">
                        Applied! Review your set and tap Save when ready.
                      </span>
                    )}
                  </div>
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
                    className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-2.5 py-1 font-v2-body text-[11px] text-v2-ink-300 hover:border-v2-info-500/60 hover:text-v2-ink-100 disabled:opacity-50"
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
                  placeholder="Ask about 5/3/1 reps, warmups, accessories, or Training Max..."
                  className="flex-1 rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 px-3 py-2 font-v2-body text-v2-sm text-v2-ink-100 placeholder:text-v2-ink-500 focus:border-v2-info-500 focus:outline-none"
                  disabled={asking}
                />
                <button
                  type="submit"
                  disabled={asking || !question.trim()}
                  className="rounded-v2-sm bg-v2-info-600 px-4 py-2 font-v2-heading text-v2-xs font-semibold uppercase tracking-[0.14em] text-v2-ink-50 hover:bg-v2-info-500 disabled:opacity-50"
                >
                  {asking ? "Thinking..." : "Ask"}
                </button>
              </form>

              {qaReply && (
                <div className="rounded-v2-sm border border-v2-surface-700 bg-v2-surface-900 p-3 space-y-2">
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
      )}
    </div>
  );
}
