import { doc, getDoc, serverTimestamp, setDoc } from "firebase/firestore";
import {
  deleteObject,
  getDownloadURL,
  ref as storageRef,
  uploadBytes,
} from "firebase/storage";
import { fb, resolveHandles } from "./client";
import {
  defaultReportSettings,
  parseReportSettings,
  type ReportPageSize,
  type ReportRangePreset,
  type ReportSettings,
} from "./schemas";
import type { Team } from "./teams";

export { defaultReportSettings };
export type { ReportPageSize, ReportRangePreset, ReportSettings };

export async function loadReportSettings(team: Team): Promise<ReportSettings> {
  const database = fb.db;
  if (!database) return defaultReportSettings(team);

  try {
    const snap = await getDoc(doc(database, "reportSettings", team));
    if (!snap.exists()) return defaultReportSettings(team);
    return parseReportSettings(snap.data(), team);
  } catch (err) {
    console.warn("Failed to load report settings", err);
    return defaultReportSettings(team);
  }
}

export async function saveReportSettings(
  team: Team,
  settings: Partial<ReportSettings>,
  uid?: string | null
): Promise<ReportSettings> {
  const database = fb.db;
  if (!database) throw new Error("Firebase is required to save report settings.");

  const normalized = parseReportSettings(settings, team);
  const ref = doc(database, "reportSettings", team);
  await setDoc(
    ref,
    {
      ...normalized,
      updatedAt: serverTimestamp(),
      updatedBy: uid ?? null,
    },
    { merge: true }
  );
  // Re-read so callers get the real server timestamp instead of an
  // optimistic Date.now() that drifts from Firestore by clock skew.
  const snap = await getDoc(ref);
  return parseReportSettings(snap.data(), team);
}

const REPORT_LOGO_PATH = (team: Team) => `reports/${team}/logo`;

export async function uploadReportLogo(team: Team, file: File): Promise<string> {
  const handles = resolveHandles();
  const storage = handles?.storage;
  if (!storage) throw new Error("Firebase Storage is required to upload a logo.");
  if (!file.type.startsWith("image/")) {
    throw new Error("Logo must be an image file.");
  }
  if (file.size > 2 * 1024 * 1024) {
    throw new Error("Logo must be smaller than 2 MB.");
  }
  const ref = storageRef(storage, REPORT_LOGO_PATH(team));
  await uploadBytes(ref, file, { contentType: file.type });
  return getDownloadURL(ref);
}

export async function deleteReportLogo(team: Team): Promise<void> {
  const handles = resolveHandles();
  const storage = handles?.storage;
  if (!storage) return;
  try {
    await deleteObject(storageRef(storage, REPORT_LOGO_PATH(team)));
  } catch (err: any) {
    // 404 = already gone. Anything else, surface.
    if (err?.code !== "storage/object-not-found") throw err;
  }
}
