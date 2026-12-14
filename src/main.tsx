import React from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import './index.css';
import './varsity.css';
import App, { APP_VERSION } from './App';
import ErrorBoundary from './ErrorBoundary';
import { AuthProvider } from './lib/auth';
import { DeviceProvider } from './lib/device';
import { syncLocalSessionsToFirebase } from './lib/db';

const THEME_STORAGE_KEY = "pl-strength-theme";
try {
  const storedTheme = localStorage.getItem(THEME_STORAGE_KEY);
  if (storedTheme === "dark") {
    document.documentElement.classList.add("theme-dark");
  } else {
    document.documentElement.classList.remove("theme-dark");
  }
} catch {}

const EXTENSION_ASYNC_RESPONSE_ERROR =
  "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received";
const EXTENSION_RUNTIME_LAST_ERROR = "Unchecked runtime.lastError";

const isKnownExtensionMessagingNoise = (value: unknown): boolean => {
  const hasKnownMessage = (message: string): boolean =>
    message.includes(EXTENSION_ASYNC_RESPONSE_ERROR) ||
    message.includes(EXTENSION_RUNTIME_LAST_ERROR);

  if (typeof value === "string") {
    return hasKnownMessage(value);
  }
  if (value instanceof Error) {
    const message = value.message || "";
    return hasKnownMessage(message);
  }
  if (value && typeof value === "object") {
    const message = (value as { message?: unknown }).message;
    return typeof message === "string" && hasKnownMessage(message);
  }
  return false;
};

// Suppress expected Firestore listener termination errors during sign-out
const originalConsoleError = console.error;
console.error = (...args: any[]) => {
  // Filter out expected Firestore channel termination errors
  const message = args[0]?.toString() || '';
  if (args.some(isKnownExtensionMessagingNoise)) {
    return;
  }
  if (message.includes('Firestore/Listen/channel') && message.includes('400')) {
    // This is expected when signing out - Firestore listeners are being cleaned up
    return;
  }
  originalConsoleError.apply(console, args);
};

window.addEventListener("error", (event) => {
  if (isKnownExtensionMessagingNoise(event.error ?? event.message)) {
    event.preventDefault();
  }
});

window.addEventListener("unhandledrejection", (event) => {
  if (isKnownExtensionMessagingNoise(event.reason)) {
    event.preventDefault();
  }
});

const root = createRoot(document.getElementById('root')!);
root.render(
  <HashRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <DeviceProvider>
      <AuthProvider>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </AuthProvider>
    </DeviceProvider>
  </HashRouter>
);

// Sync any orphaned local sessions to Firebase on startup
// This handles cases where sessions were saved offline and need to sync
syncLocalSessionsToFirebase().then((count) => {
  if (count > 0) {
    console.log(`Startup sync: pushed ${count} local session(s) to Firebase`);
  }
}).catch((err) => {
  console.warn('Startup sync failed:', err);
});

// Register SW only in production; purge in dev to prevent CSS/JS from being served stale.
if ('serviceWorker' in navigator) {
  if (import.meta.env.PROD) {
    // Navigation is network-first and Vite fingerprints the JS and CSS.
    // A tab already running this build doesn't need a second page load.
    const broadcast = new BroadcastChannel("sw-updates");
    broadcast.addEventListener("message", ({ data }) => {
      if (data?.type === "SW_UPDATED" && data.version !== `pl-strength-v${APP_VERSION}`) {
        showUpdatePrompt();
      }
    });

    const register = async () => {
      try {
        const registration = await navigator.serviceWorker.register("/sw.js");
        // sw.js takes control immediately and broadcasts its version on activation.
        setInterval(() => {
          if (!document.hidden && navigator.onLine) void registration.update().catch(() => {});
        }, 60000);
      } catch (err) {
        console.warn("SW registration failed", err);
      }
    };
    if (document.readyState === "complete") void register();
    else window.addEventListener("load", register, { once: true });
  } else {
    navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister()));
    caches?.keys?.().then(keys => keys.forEach(k => caches.delete(k)));
  }
}

// Show update prompt to user
function showUpdatePrompt() {
  // Don't show multiple prompts
  if (document.getElementById('update-prompt')) return;
  
  const prompt = document.createElement('div');
  prompt.id = 'update-prompt';
  prompt.innerHTML = `
    <div style="
      position: fixed;
      bottom: 20px;
      left: 50%;
      transform: translateX(-50%);
      background: linear-gradient(135deg, #1e40af 0%, #3b82f6 100%);
      color: white;
      padding: 16px 24px;
      border-radius: 12px;
      box-shadow: 0 10px 40px rgba(0,0,0,0.3);
      z-index: 10000;
      display: flex;
      align-items: center;
      gap: 16px;
      font-family: system-ui, -apple-system, sans-serif;
      max-width: 90vw;
      animation: slideUp 0.3s ease-out;
    ">
      <style>
        @keyframes slideUp {
          from { transform: translateX(-50%) translateY(100px); opacity: 0; }
          to { transform: translateX(-50%) translateY(0); opacity: 1; }
        }
      </style>
      <span style="font-size: 14px;">🎉 A New Version Is Available!</span>
      <button id="update-btn" style="
        background: white;
        color: #1e40af;
        border: none;
        padding: 8px 16px;
        border-radius: 8px;
        font-weight: 600;
        cursor: pointer;
        font-size: 14px;
        transition: transform 0.1s;
      ">Update Now</button>
      <button id="dismiss-btn" style="
        background: transparent;
        color: rgba(255,255,255,0.8);
        border: none;
        padding: 4px;
        cursor: pointer;
        font-size: 18px;
        line-height: 1;
      ">✕</button>
    </div>
  `;
  
  document.body.appendChild(prompt);
  
  document.getElementById('update-btn')?.addEventListener('click', () => {
    // Clear caches and always reload, even if cache deletion fails.
    caches
      .keys()
      .then(keys => Promise.all(keys.map(k => caches.delete(k))))
      .catch(() => undefined)
      .finally(() => {
        window.location.reload();
      });
  });
  
  document.getElementById('dismiss-btn')?.addEventListener('click', () => {
    prompt.remove();
  });
}
