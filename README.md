# Steady — Resolution Accountant

A calm, ADHD-friendly Progressive Web App (PWA) for building New Year's resolutions, designed to run statically on **GitHub Pages** with zero backend required.

## Features
- **Flexible scheduling**: Daily, specific days of the week, or `X times/week`, with multiple reminder times, optional duration, and optional end date.
- **Ring & vibrate alarms**: Synthesized Web Audio tones (Soft Marimba, Clear Bell, Urgent Pulse), vibration patterns on Android, rotating prompt messages (to prevent alarm fatigue), and an optional anti-dismiss check-back timer.
- **Guaranteed lock-screen alerts via `.ics`**: Tap **Calendar (.ics)** on any habit to add a recurring event with an OS-level alert that rings/vibrates even when the app is closed—and links straight back to that habit's focus timer.
- **ADHD-friendly momentum**:
  - **2-minute fallback ("Mini version")** for every habit that still counts as a win.
  - **Low-energy mode** toggle to surface only mini versions and 2-minute timers.
  - **One-tap skip reasons** (`Wrong time`, `Too big`, `Low energy`, `Hyperfocused`).
  - **Forgiving weekly consistency** (`4/5 this week` + 7-day dots) instead of fragile streak resets.
  - **Built-in focus micro-timer** with completion chime and haptics.
- **Private & offline-first**: Data lives in `localStorage` with JSON backup/restore and a Service Worker for offline use.

## Deploy on GitHub Pages
1. Push this repository to GitHub (`main` branch).
2. Open **Settings → Pages** in your repository.
3. Under **Build and deployment**, select **Deploy from a branch** → Branch: `main` → Folder: `/ (root)` → **Save**.
4. Visit `https://parsa2343.github.io/Resolutionaccountant/` on your phone and install it via **Add to Home Screen**.
