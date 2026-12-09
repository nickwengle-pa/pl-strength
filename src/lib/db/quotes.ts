import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  where,
} from "firebase/firestore";
import { fb } from "./client";
import { parseCustomQuote, parseFeaturedQuote } from "./schemas";

// ---- Custom Quotes for NFC Welcome Screen ----

export type CustomQuote = {
  id?: string;
  text: string;
  author: string;
  createdAt?: Date;
  createdBy?: string;
};

/**
 * Load all custom quotes from Firestore (org-level collection).
 * Falls back to empty array if Firebase is unavailable.
 */
export async function loadCustomQuotes(): Promise<CustomQuote[]> {
  const database = fb.db;
  if (!database) return [];

  try {
    const quotesRef = collection(database, "quotes");
    const q = query(quotesRef, orderBy("createdAt", "desc"));
    const snapshot = await getDocs(q);
    return snapshot.docs.map((docSnap) => parseCustomQuote(docSnap.id, docSnap.data()));
  } catch (err) {
    console.warn("Failed to load custom quotes", err);
    return [];
  }
}

/**
 * Save a new custom quote to Firestore.
 * Only coaches should call this.
 */
export async function saveCustomQuote(
  quote: { text: string; author: string },
  uid?: string
): Promise<string | null> {
  const database = fb.db;
  if (!database) return null;

  try {
    const quotesRef = collection(database, "quotes");
    const docRef = await addDoc(quotesRef, {
      text: quote.text.trim(),
      author: quote.author.trim() || "Unknown",
      createdAt: serverTimestamp(),
      createdBy: uid ?? null,
    });
    return docRef.id;
  } catch (err) {
    console.warn("Failed to save custom quote", err);
    return null;
  }
}

/**
 * Delete a custom quote from Firestore.
 */
export async function deleteCustomQuote(quoteId: string): Promise<boolean> {
  const database = fb.db;
  if (!database) return false;

  try {
    await deleteDoc(doc(database, "quotes", quoteId));
    return true;
  } catch (err) {
    console.warn("Failed to delete custom quote", err);
    return false;
  }
}

// ---- NFC Tag Tap Logging ----

export type NfcTapLog = {
  tagId: string;
  timestamp: Date;
  uid?: string;
};

/**
 * Log an NFC tag tap for analytics.
 * This is fire-and-forget - failures are silent.
 */
export async function logNfcTap(tagId: string, uid?: string): Promise<void> {
  const database = fb.db;
  if (!database) return;

  try {
    const logsRef = collection(database, "nfcTaps");
    await addDoc(logsRef, {
      tagId,
      timestamp: serverTimestamp(),
      uid: uid ?? null,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
    });
  } catch (err) {
    // Silent fail - analytics not critical
    console.debug("NFC tap log failed", err);
  }
}

/**
 * Get NFC tap statistics (for admin dashboard).
 * Returns tap counts per tag for the last N days.
 */
export async function getNfcTapStats(days = 30): Promise<Record<string, number>> {
  const database = fb.db;
  if (!database) return {};

  try {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);

    const logsRef = collection(database, "nfcTaps");
    const q = query(logsRef, where("timestamp", ">=", cutoff));
    const snapshot = await getDocs(q);

    const counts: Record<string, number> = {};
    snapshot.docs.forEach((docSnap) => {
      const data = docSnap.data();
      const tag = typeof data?.tagId === "string" && data.tagId ? data.tagId : "unknown";
      counts[tag] = (counts[tag] ?? 0) + 1;
    });

    return counts;
  } catch (err) {
    console.warn("Failed to get NFC tap stats", err);
    return {};
  }
}

// ---- Featured Quote of the Day ----

export type FeaturedQuote = {
  text: string;
  author: string;
  date: string; // YYYY-MM-DD format
  setBy?: string;
};

function getTodayDateString(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/**
 * Get the featured quote for today (if one was set).
 * Returns null if no featured quote or if it's from a different day.
 */
export async function getFeaturedQuote(): Promise<FeaturedQuote | null> {
  const database = fb.db;
  if (!database) return null;

  try {
    const docRef = doc(database, "settings", "featuredQuote");
    const snapshot = await getDoc(docRef);
    if (!snapshot.exists()) return null;

    return parseFeaturedQuote(snapshot.data(), getTodayDateString());
  } catch (err) {
    console.warn("Failed to get featured quote", err);
    return null;
  }
}

/**
 * Set a quote as the featured quote for today only.
 * Tomorrow it will automatically revert to the normal rotation.
 */
export async function setFeaturedQuote(
  quote: { text: string; author: string },
  uid?: string
): Promise<boolean> {
  const database = fb.db;
  if (!database) return false;

  try {
    const docRef = doc(database, "settings", "featuredQuote");
    await setDoc(docRef, {
      text: quote.text.trim(),
      author: quote.author.trim() || "Unknown",
      date: getTodayDateString(),
      setBy: uid ?? null,
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (err) {
    console.warn("Failed to set featured quote", err);
    return false;
  }
}

/**
 * Clear the featured quote (revert to normal rotation).
 */
export async function clearFeaturedQuote(): Promise<boolean> {
  const database = fb.db;
  if (!database) return false;

  try {
    const docRef = doc(database, "settings", "featuredQuote");
    await deleteDoc(docRef);
    return true;
  } catch (err) {
    console.warn("Failed to clear featured quote", err);
    return false;
  }
}
