import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getDownloadURL, ref } from 'firebase/storage';
import { tryInitFirebase } from '../lib/firebase';

/**
 * Storage path for the program PDF. This file deliberately does NOT live in
 * public/ — anything there is served by Cloudflare to anyone with the URL,
 * with no sign-in required. Fetching through Storage means the read is gated
 * by storage.rules (auth required).
 */
const GUIDE_PATH = 'guides/531-lifting.pdf';

export default function Guide() {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const fb = tryInitFirebase();
    if (!fb) {
      setError('Could not connect to storage. Check your connection and reload.');
      return;
    }

    getDownloadURL(ref(fb.storage, GUIDE_PATH))
      .then((downloadUrl) => {
        if (!cancelled) setUrl(downloadUrl);
      })
      .catch((err) => {
        if (cancelled) return;
        // storage/object-not-found means the PDF hasn't been uploaded yet;
        // storage/unauthorized means rules rejected the read.
        console.warn('Guide PDF load failed', err);
        setError(
          err?.code === 'storage/object-not-found'
            ? 'The program guide has not been uploaded yet. Ask a coach to add it.'
            : 'You do not have access to the program guide, or it failed to load.',
        );
      });

    return () => { cancelled = true; };
  }, []);

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <h1 className="font-v2-heading mb-4">Program Guide</h1>
      <p className="mb-4 p-4 bg-v2-surface-900 border-l-4 border-v2-accent-700 text-sm">
        New to PL Strength? Open your{" "}
        <Link to="/profile" className="text-v2-accent-300 underline font-semibold">
          profile
        </Link>{" "}
        and select “Show Tutorial Again” for a walkthrough.
      </p>

      {error && (
        <div className="p-4 bg-v2-warn-950/30 border border-v2-warn-600 rounded-v2-sm text-v2-warn-300 text-sm">
          {error}
        </div>
      )}

      {!error && !url && (
        <div className="p-4 text-v2-ink-400 text-sm">Loading the program guide...</div>
      )}

      {url && (
        <>
          <div className="flex gap-2 mb-3">
            <a className="btn-v2-primary" href={url} target="_blank" rel="noreferrer">
              Open PDF In New Tab
            </a>
          </div>
          <div className="border rounded-xl overflow-hidden" style={{ height: '80vh' }}>
            <iframe
              title="Program PDF"
              src={`${url}#view=FitH`}
              style={{ width: '100%', height: '100%' }}
            />
          </div>
        </>
      )}
    </div>
  );
}
