const tone = (channel) => `rgb(var(--${channel}) / <alpha-value>)`;

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./index.html", "./src/**/*.{ts,tsx,js,jsx}"],
  theme: {
    extend: {
      colors: {
        brand: {
          50:  "#fff1f2",
          100: "#ffe4e6",
          200: "#fecdd3",
          300: "#fda4af",
          400: "#fb7185",
          500: "#ef4444",
          600: "#7a0f18", /* Dragons primary */
          700: "#640d14",
          800: "#4c0a10",
          900: "#33070b"
        },
        v2: {
          surface: {
            50:  "#F8FAFC", 100: "#F1F5F9", 200: "#E2E8F0", 300: "#CBD5E1",
            400: "#94A3B8", 500: "#64748B", 600: "#747a80", 700: tone("edge-rgb"),
            800: tone("line-rgb"), 900: tone("panel-rgb"), 950: tone("page-rgb")
          },
          ink: {
            50: tone("ink-rgb"), 100: tone("ink-rgb"), 200: tone("body-rgb"), 300: tone("body-rgb"),
            400: tone("muted-rgb"), 500: tone("muted-rgb"), 600: tone("muted-rgb"), 700: "#374151",
            800: "#1F2937", 900: "#111827", 950: "#030712"
          },
          accent: {
            50:  "#FFF1F2", 100: tone("red-text"), 200: tone("red-text"), 300: tone("red-text"),
            400: tone("red-text"), 500: "#DC2626", 600: "#af1b2c", 700: "#961a2b",
            800: "#781523", 900: "#60101d", 950: tone("red-tint")
          },
          success: {
            50:  "#ECFDF5", 100: tone("green-text"), 200: tone("green-text"), 300: tone("green-text"),
            400: tone("green-text"), 500: "#10B981", 600: "#087553", 700: "#047857",
            800: "#065F46", 900: tone("green-tint"), 950: tone("green-tint")
          },
          warn: {
            50:  "#FFFBEB", 100: tone("amber-text"), 200: tone("amber-text"), 300: tone("amber-text"),
            400: tone("amber-text"), 500: "#F59E0B", 600: "#D97706", 700: "#B45309",
            800: "#92400E", 900: tone("amber-tint"), 950: tone("amber-tint")
          },
          danger: {
            50:  "#FFF1F2", 100: tone("red-text"), 200: tone("red-text"), 300: tone("red-text"),
            400: tone("red-text"), 500: "#F43F5E", 600: "#b92038", 700: "#BE123C",
            800: "#9F1239", 900: tone("red-tint"), 950: tone("red-tint")
          },
          info: {
            50:  "#EFF6FF", 100: tone("blue-text"), 200: tone("blue-text"), 300: tone("blue-text"),
            400: tone("blue-text"), 500: "#3B82F6", 600: "#245b9a", 700: "#1D4ED8",
            800: "#1E40AF", 900: tone("blue-tint"), 950: tone("blue-tint")
          }
        }
      },
      fontFamily: {
        "v2-heading": ['"Barlow Condensed"', "system-ui", "sans-serif"],
        "v2-body":    ['Barlow', "system-ui", "sans-serif"],
        "v2-mono":    ['"JetBrains Mono"', "ui-monospace", "monospace"]
      },
      fontSize: {
        "v2-xs":      ["12px", "16px"],
        "v2-sm":      ["14px", "20px"],
        "v2-base":    ["16px", "24px"],
        "v2-lg":      ["18px", "28px"],
        "v2-xl":      ["22px", "28px"],
        "v2-2xl":     ["28px", "32px"],
        "v2-3xl":     ["34px", "36px"],
        "v2-display": ["56px", "56px"]
      },
      spacing: {
        touch: "44px",
        "touch-lg": "56px",
        "gutter-mobile": "16px"
      },
      boxShadow: {
        soft: "0 1px 2px rgba(0,0,0,0.04), 0 8px 24px rgba(0,0,0,0.06)",
        "v2-elev-1":   "none",
        "v2-elev-2":   "0 1px 3px rgb(0 0 0 / .06)",
        "v2-elev-3":   "0 10px 15px rgba(2,6,23,.1), 0 20px 25px rgba(2,6,23,.1)",
        "v2-glow-pr":  "0 0 16px rgba(251,191,36,.55), 0 0 40px rgba(251,191,36,.25)"
      },
      borderRadius: {
        '2xl':    '1rem',
        'v2-sm':  '6px',
        'v2-md':  '10px',
        'v2-lg':  '14px',
        'v2-xl':  '20px',
        'v2-2xl': '28px',
        'v2-full': '9999px'
      },
      transitionDuration: {
        "v2-quick": "150ms",
        "v2-base":  "200ms",
        "v2-slow":  "300ms"
      },
      transitionTimingFunction: {
        "v2-standard": "cubic-bezier(0.2, 0, 0, 1)",
        "v2-entrance": "cubic-bezier(0.16, 1, 0.3, 1)"
      }
    }
  },
  plugins: [],
};
