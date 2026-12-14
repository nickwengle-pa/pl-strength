import React, { Suspense, lazy, useEffect, useRef } from "react";
import { Routes, Route, Navigate, useLocation, useNavigate } from "react-router-dom";
import NavV2 from "./components/NavV2";
import ActiveAthleteBanner from "./components/ActiveAthleteBanner";
import { useAuth } from "./lib/auth";
import { ActiveAthleteProvider } from "./context/ActiveAthleteContext";
import { ToastProvider } from "./context/ToastContext";

const HomeV2 = lazy(() => import("./routes/HomeV2"));
const SessionV2 = lazy(() => import("./routes/SessionV2"));
const RosterV2 = lazy(() => import("./routes/RosterV2"));
const CalculatorV2 = lazy(() => import("./routes/CalculatorV2"));
const SummaryV2 = lazy(() => import("./routes/SummaryV2"));
const ProgressV2 = lazy(() => import("./routes/ProgressV2"));
const SheetsV2 = lazy(() => import("./routes/SheetsV2"));
const AdminV2 = lazy(() => import("./routes/AdminV2"));
const ProfileV2 = lazy(() => import("./routes/ProfileV2"));
const ExercisesV2 = lazy(() => import("./routes/ExercisesV2"));
const ProgramOutlineV2 = lazy(() => import("./routes/ProgramOutlineV2"));
const AttendanceV2 = lazy(() => import("./routes/AttendanceV2"));
const SignInV2 = lazy(() => import("./routes/SignInV2"));
const WelcomeV2 = lazy(() => import("./routes/WelcomeV2"));
const TurfV2 = lazy(() => import("./routes/TurfV2"));
const AccessoryV2 = lazy(() => import("./routes/AccessoryV2"));
const FootballSimulatorV2 = lazy(() => import("./routes/FootballSimulatorV2"));
const SeasonV2 = lazy(() => import("./routes/SeasonV2"));
const Guide = lazy(() => import("./routes/Guide"));

// App version - keep in sync with public/sw.js CACHE_NAME
export const APP_VERSION = "3.2.0";

function RouteLoader() {
  return (
    <div className="min-h-[60vh] flex items-center justify-center bg-v2-surface-950">
      <span className="font-v2-heading text-v2-xs uppercase tracking-[0.22em] text-v2-ink-500 animate-pulse">
        Loading...
      </span>
    </div>
  );
}

export default function App() {
  const { user, initializing, signingInWithLink } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const authStateRef = useRef<"signed-in" | "signed-out" | null>(null);

  // Allow /welcome route without auth redirect (handle optional trailing slash)
  const isWelcomePage = location.pathname.replace(/\/$/, "") === "/welcome";

  useEffect(() => {
    if (initializing || signingInWithLink) return;
    if (isWelcomePage) return; // Don't redirect from welcome page
    const nextState = user ? "signed-in" : "signed-out";
    if (authStateRef.current === nextState) return;
    authStateRef.current = nextState;
    if (location.pathname !== "/") {
      navigate("/", { replace: true });
    }
  }, [user, initializing, signingInWithLink, location.pathname, navigate, isWelcomePage]);

  // Welcome page is always accessible (NFC landing)
  if (isWelcomePage) {
    return (
      <Suspense fallback={<RouteLoader />}>
        <WelcomeV2 />
      </Suspense>
    );
  }

  if (initializing || signingInWithLink) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-v2-surface-950 text-v2-ink-400 font-v2-heading uppercase tracking-[0.2em] text-xs">
        Loading Your Account...
      </div>
    );
  }

  if (!user) {
    return (
      <Suspense fallback={<RouteLoader />}>
        <SignInV2 />
      </Suspense>
    );
  }

  return (
    <ToastProvider>
      <ActiveAthleteProvider>
        <div className="app-shell min-h-full flex flex-col">
          <div className="print:hidden">
            <NavV2 />
            <ActiveAthleteBanner />
          </div>
          <main className="flex-1">
            <Suspense fallback={<RouteLoader />}>
              <Routes>
                <Route path="/" element={<HomeV2 />} />
                <Route path="/session" element={<SessionV2 />} />
                <Route path="/summary" element={<SummaryV2 />} />
                <Route path="/progress" element={<ProgressV2 />} />
                <Route path="/calculator" element={<CalculatorV2 />} />
                <Route path="/sheets" element={<SheetsV2 />} />
                <Route path="/program-outline" element={<ProgramOutlineV2 />} />
                <Route path="/exercises" element={<ExercisesV2 />} />
                <Route path="/turf" element={<TurfV2 />} />
                <Route path="/accessory" element={<AccessoryV2 />} />
                <Route path="/roster" element={<RosterV2 />} />
                <Route path="/attendance" element={<AttendanceV2 />} />
                <Route path="/admin" element={<AdminV2 />} />
                <Route path="/football" element={<FootballSimulatorV2 />} />
                <Route path="/season" element={<SeasonV2 />} />
                <Route path="/guide" element={<Guide />} />
                <Route path="/profile" element={<ProfileV2 />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Suspense>
          </main>
          <footer className="py-2 text-center text-xs text-v2-ink-400 print:hidden">
            v{APP_VERSION}
          </footer>
        </div>
      </ActiveAthleteProvider>
    </ToastProvider>
  );
}
