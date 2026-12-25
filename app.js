(() => {
  'use strict';

  const STORAGE_KEY = 'steady_resolution_accountant_v1';
  const RING_CIRCUMFERENCE = 2 * Math.PI * 96; // 603.185

  const ROTATING_PROMPTS = [
    'Just start for 2 minutes—you can stop after that.',
    'Future you will be really glad you touched this today.',
    'Tiny version still counts as a real win.',
    'One calm rep builds the habit loop.',
    'No perfection needed. Show up for a minute.'
  ];

  const DAY_SHORT = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const DAY_ICAL = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

  function defaultState() {
    return {
      habits: [
        {
          id: uid(),
          title: 'Move my body',
          mini: 'Put on shoes and stretch for 2 minutes',
          anchor: 'After morning coffee, in the living room',
          freq: 'daily',
          days: [1, 2, 3, 4, 5, 6, 0],
          dailyTarget: 1,
          weeklyTarget: 7,
          reminderMode: 'fixed',
          times: ['09:00'],
          windowStart: '09:00',
          windowEnd: '21:00',
          randomCount: 1,
          duration: 20,
          endDate: '',
          enabled: true,
          createdAt: todayKey()
        },
        {
          id: uid(),
          title: 'Read 10 pages',
          mini: 'Read just 1 paragraph before bed',
          anchor: 'After brushing teeth, on the couch',
          freq: 'weekly',
          days: [1, 3, 5],
          dailyTarget: 1,
          weeklyTarget: 4,
          reminderMode: 'fixed',
          times: ['21:00'],
          windowStart: '18:00',
          windowEnd: '22:00',
          randomCount: 1,
          duration: 15,
          endDate: '',
          enabled: true,
          createdAt: todayKey()
        }
      ],
      logs: {}, // { 'YYYY-MM-DD': { [habitId]: { status: 'done'|'mini'|'skipped', count?: number, reason?: string, at: string } } }
      settings: {
        tone: 'marimba',
        vibrate: true,
        rotatingPrompts: true,
        followUpMinutes: 10,
        lowEnergyMode: false,
        theme: 'auto'
      },
      firedAlarms: {}, // { 'YYYY-MM-DD|habitId|HH:MM': true }
      dailyRandomTimes: {} // { 'YYYY-MM-DD': { [habitId]: ['10:42', '15:18'] } }
    };
  }

  let state = loadState();
  let activeView = 'today';
  let deferredInstallPrompt = null;
  let audioCtx = null;
  let alarmLoopTimer = null;
  let vibrateLoopTimer = null;
  let currentAlarmHabitId = null;
  let skipTargetHabitId = null;
  let lastCompletedHabitId = null;

  // Snooze & follow-up queues (in-memory while app is open)
  const pendingFollowUps = new Map(); // habitId -> timestamp ms

  // Micro-timer state
  let timerState = {
    habitId: null,
    totalSec: 900,
    remainingSec: 900,
    running: false,
    intervalId: null
  };

  // ---------- Utility Helpers ----------
  function uid() {
    return 'h_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function todayKey(date = new Date()) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function timeKey(date = new Date()) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function formatDisplayTime(hhmm) {
    if (!hhmm || !hhmm.includes(':')) return hhmm;
    const [h, m] = hhmm.split(':').map(Number);
    const suffix = h >= 12 ? 'PM' : 'AM';
    const hour12 = h % 12 || 12;
    return `${hour12}:${pad(m)} ${suffix}`;
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str ?? '';
    return div.innerHTML;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return {
        ...defaultState(),
        ...parsed,
        settings: { ...defaultState().settings, ...(parsed.settings || {}) },
        logs: parsed.logs || {},
        firedAlarms: parsed.firedAlarms || {},
        dailyRandomTimes: parsed.dailyRandomTimes || {}
      };
    } catch {
      return defaultState();
    }
  }

  function saveState() {
    // Prune old firedAlarms and dailyRandomTimes keys beyond today
    const tk = todayKey();
    const cleaned = {};
    for (const key of Object.keys(state.firedAlarms || {})) {
      if (key.startsWith(tk + '|')) cleaned[key] = true;
    }
    state.firedAlarms = cleaned;

    const todayRand = state.dailyRandomTimes?.[tk];
    state.dailyRandomTimes = todayRand ? { [tk]: todayRand } : {};
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function isHabitScheduledOn(habit, date = new Date()) {
    if (!habit.enabled) return false;
    const dk = todayKey(date);
    if (habit.endDate && dk > habit.endDate) return false;
    if (habit.freq === 'daily') return true;
    if (habit.freq === 'days') return Array.isArray(habit.days) && habit.days.includes(date.getDay());
    if (habit.freq === 'weekly') return true; // flexible weekly target shows each day until hit
    return true;
  }

  function getLog(dk, habitId) {
    return state.logs[dk]?.[habitId] || null;
  }

  function setLog(dk, habitId, entry) {
    if (!state.logs[dk]) state.logs[dk] = {};
    if (entry === null) {
      delete state.logs[dk][habitId];
    } else {
      state.logs[dk][habitId] = { ...entry, at: new Date().toISOString() };
    }
    saveState();
  }

  function getLast7Days() {
    const days = [];
    const now = new Date();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      days.push(d);
    }
    return days;
  }

  function getDailyTarget(habit) {
    return Math.max(1, Number(habit?.dailyTarget) || 1);
  }

  function getLogCount(entry) {
    if (!entry || entry.status === 'skipped') return 0;
    if (typeof entry.count === 'number' && entry.count >= 0) return entry.count;
    return (entry.status === 'done' || entry.status === 'mini') ? 1 : 0;
  }

  function isEntryComplete(habit, entry) {
    if (!entry || (entry.status !== 'done' && entry.status !== 'mini')) return false;
    return getLogCount(entry) >= getDailyTarget(habit);
  }

  function parseMinutes(hhmm, fallback = 540) {
    if (!hhmm || !hhmm.includes(':')) return fallback;
    const [h, m] = hhmm.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return fallback;
    return h * 60 + m;
  }

  function minutesToHHMM(totalMin) {
    const clamped = Math.max(0, Math.min(1439, Math.round(totalMin)));
    return `${pad(Math.floor(clamped / 60))}:${pad(clamped % 60)}`;
  }

  function getTodayAlarmTimes(habit) {
    const mode = habit.reminderMode || 'fixed';
    if (mode === 'none') return [];
    if (mode === 'fixed') return Array.isArray(habit.times) ? habit.times : [];

    // Random within a time window (generated once per day and cached)
    const tk = todayKey();
    if (!state.dailyRandomTimes) state.dailyRandomTimes = {};
    if (!state.dailyRandomTimes[tk]) state.dailyRandomTimes[tk] = {};
    const existing = state.dailyRandomTimes[tk][habit.id];
    if (Array.isArray(existing) && existing.length > 0) return existing;

    const startMin = parseMinutes(habit.windowStart || '09:00', 540);
    let endMin = parseMinutes(habit.windowEnd || '21:00', 1260);
    if (endMin <= startMin) endMin = Math.min(1439, startMin + 60);
    const count = Math.max(1, Math.min(12, Number(habit.randomCount) || 1));
    const span = endMin - startMin;

    // Divide the window into equal slices and pick a random minute inside each slice so reminders stay spread out
    const times = [];
    for (let i = 0; i < count; i++) {
      const sliceStart = startMin + (span * i) / count;
      const sliceEnd = startMin + (span * (i + 1)) / count;
      const pick = sliceStart + Math.random() * Math.max(0, sliceEnd - sliceStart);
      times.push(minutesToHHMM(pick));
    }
    const uniqueSorted = Array.from(new Set(times)).sort();
    state.dailyRandomTimes[tk][habit.id] = uniqueSorted;
    saveState();
    return uniqueSorted;
  }

  function getHabitWeeklyWins(habitId) {
    const habit = state.habits.find(h => h.id === habitId);
    return getLast7Days().reduce((acc, d) => {
      const entry = getLog(todayKey(d), habitId);
      return acc + (habit ? (isEntryComplete(habit, entry) ? 1 : 0) : (entry && (entry.status === 'done' || entry.status === 'mini') ? 1 : 0));
    }, 0);
  }

  function computeWeeklyConsistency() {
    const days = getLast7Days();
    let expected = 0;
    let completed = 0;

    for (const habit of state.habits.filter(h => h.enabled)) {
      if (habit.freq === 'weekly') {
        const target = Math.max(1, Number(habit.weeklyTarget) || 3);
        const wins = getHabitWeeklyWins(habit.id);
        expected += target;
        completed += Math.min(wins, target);
      } else {
        for (const d of days) {
          if (isHabitScheduledOn(habit, d)) {
            expected += 1;
            const entry = getLog(todayKey(d), habit.id);
            if (isEntryComplete(habit, entry)) {
              completed += 1;
            }
          }
        }
      }
    }
    return { completed, expected };
  }

  function formatScheduleSummary(habit) {
    const dailyTarget = getDailyTarget(habit);
    let freqText = 'Daily';
    if (habit.freq === 'days') {
      freqText = (habit.days || []).map(d => DAY_SHORT[d]).join(' · ') || 'No days';
    } else if (habit.freq === 'weekly') {
      freqText = `${habit.weeklyTarget || 3}×/week`;
    }
    if (dailyTarget > 1) {
      freqText += ` (${dailyTarget}×/day)`;
    }

    const mode = habit.reminderMode || 'fixed';
    let reminderText = '';
    if (mode === 'none') {
      reminderText = 'No reminder';
    } else if (mode === 'random') {
      const cnt = Math.max(1, Number(habit.randomCount) || 1);
      reminderText = `Random ${formatDisplayTime(habit.windowStart || '09:00')}–${formatDisplayTime(habit.windowEnd || '21:00')} (${cnt}×)`;
    } else {
      reminderText = (habit.times || []).map(formatDisplayTime).join(', ');
    }

    const parts = [freqText];
    if (reminderText) parts.push(reminderText);
    if (habit.duration) parts.push(`${habit.duration} min`);
    return parts.join(' • ');
  }

  function pickPrompt(habit) {
    if (!state.settings.rotatingPrompts) {
      return habit.anchor || habit.mini || 'Take one calm step right now.';
    }
    const idx = Math.floor((Date.now() / 60000 + habit.title.length) % ROTATING_PROMPTS.length);
    return habit.anchor ? `${habit.anchor} — ${ROTATING_PROMPTS[idx]}` : ROTATING_PROMPTS[idx];
  }

  // ---------- Toast ----------
  let toastTimeout = null;
  function showToast(message) {
    const el = document.getElementById('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
      el.hidden = true;
    }, 2800);
  }

  // ---------- Theme ----------
  function applyTheme() {
    const pref = state.settings.theme;
    const isDark = pref === 'dark' || (pref === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    const toggle = document.getElementById('toggle-theme');
    if (toggle) toggle.checked = isDark;
  }

  // ---------- Web Audio & Vibration ----------
  function ensureAudioContext() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playToneOnce(toneName = state.settings.tone) {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    const notes = {
      marimba: [
        { freq: 523.25, t: 0, d: 0.24, g: 0.2 },
        { freq: 659.25, t: 0.14, d: 0.28, g: 0.18 },
        { freq: 783.99, t: 0.28, d: 0.38, g: 0.16 }
      ],
      chime: [
        { freq: 880, t: 0, d: 0.55, g: 0.18 },
        { freq: 1174.66, t: 0.18, d: 0.65, g: 0.14 }
      ],
      pulse: [
        { freq: 680, t: 0, d: 0.14, g: 0.24 },
        { freq: 680, t: 0.2, d: 0.14, g: 0.24 },
        { freq: 880, t: 0.4, d: 0.22, g: 0.22 }
      ]
    };

    const seq = notes[toneName] || notes.marimba;
    seq.forEach(n => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = toneName === 'pulse' ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.t);
      gain.gain.setValueAtTime(0.0001, now + n.t);
      gain.gain.linearRampToValueAtTime(n.g, now + n.t + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.t + n.d);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.t);
      osc.stop(now + n.t + n.d + 0.03);
    });
  }

  function playRewardChime() {
    const ctx = ensureAudioContext();
    if (ctx) {
      const now = ctx.currentTime;
      [523.25, 659.25, 1046.5].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.07);
        gain.gain.setValueAtTime(0.0001, now + i * 0.07);
        gain.gain.linearRampToValueAtTime(0.14, now + i * 0.07 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.07 + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.07);
        osc.stop(now + i * 0.07 + 0.3);
      });
    }
    if (state.settings.vibrate && navigator.vibrate) {
      navigator.vibrate([25, 35, 35]);
    }
  }

  function startAlarmFeedback() {
    stopAlarmFeedback();
    playToneOnce();
    alarmLoopTimer = setInterval(() => playToneOnce(), 2600);
    if (state.settings.vibrate && navigator.vibrate) {
      navigator.vibrate([280, 140, 280, 140, 420]);
      vibrateLoopTimer = setInterval(() => {
        if (navigator.vibrate) navigator.vibrate([280, 140, 280]);
      }, 2600);
    }
  }

  function stopAlarmFeedback() {
    clearInterval(alarmLoopTimer);
    clearInterval(vibrateLoopTimer);
    alarmLoopTimer = null;
    vibrateLoopTimer = null;
    if (navigator.vibrate) navigator.vibrate(0);
  }

  // ---------- Notifications ----------
  function updateNotifStatusUI() {
    const badge = document.getElementById('notif-status-badge');
    const btn = document.getElementById('btn-enable-notifs');
    if (!('Notification' in window)) {
      badge.textContent = 'Unsupported';
      badge.className = 'status-badge';
      btn.disabled = true;
      btn.textContent = 'Not supported here';
      return;
    }
    const perm = Notification.permission;
    if (perm === 'granted') {
      badge.textContent = 'Ready';
      badge.className = 'status-badge done';
      btn.textContent = 'Notifications enabled';
    } else if (perm === 'denied') {
      badge.textContent = 'Blocked';
      badge.className = 'status-badge skipped';
      btn.textContent = 'Blocked in browser';
    } else {
      badge.textContent = 'Off';
      badge.className = 'status-badge';
      btn.textContent = 'Enable notifications';
    }
  }

  async function requestNotificationPermission() {
    ensureAudioContext();
    if (!('Notification' in window)) {
      showToast('This browser does not support notifications.');
      return;
    }
    try {
      const result = await Notification.requestPermission();
      updateNotifStatusUI();
      if (result === 'granted') {
        playRewardChime();
        showToast('Notifications enabled! Keep tab open or use .ics for background.');
      } else {
        showToast('Permission not granted—in-app ringing & .ics still work.');
      }
    } catch {
      showToast('Could not request notification permission.');
    }
  }

  function sendSystemNotification(habit, bodyText) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const options = {
      body: bodyText,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: `steady-${habit.id}`,
      renotify: true,
      vibrate: state.settings.vibrate ? [240, 120, 240] : undefined,
      data: { habitId: habit.id }
    };
    if (navigator.serviceWorker?.controller) {
      navigator.serviceWorker.ready.then(reg => {
        reg.showNotification(habit.title, options).catch(() => {});
      });
    } else {
      try {
        const n = new Notification(habit.title, options);
        n.onclick = () => {
          window.focus();
          openTimer(habit.id);
        };
      } catch {
        // Fallback handled by in-app alarm overlay
      }
    }
  }

  // ---------- Alarm Engine ----------
  function triggerAlarm(habit, isFollowUp = false) {
    currentAlarmHabitId = habit.id;
    const prompt = isFollowUp
      ? 'Quick check-back: did you get a chance to start yet?'
      : pickPrompt(habit);

    document.getElementById('alarm-eyebrow').textContent = isFollowUp ? 'Gentle Check-back' : 'Time for your habit';
    document.getElementById('alarm-title').textContent = habit.title;
    document.getElementById('alarm-prompt').textContent = prompt;
    const miniBtn = document.getElementById('btn-alarm-mini');
    miniBtn.textContent = habit.mini ? `Mini: ${habit.mini}` : 'Do 2-min mini version';
    document.getElementById('alarm-overlay').hidden = false;

    startAlarmFeedback();
    sendSystemNotification(habit, prompt);
  }

  function closeAlarmOverlay() {
    stopAlarmFeedback();
    document.getElementById('alarm-overlay').hidden = true;
    currentAlarmHabitId = null;
  }

  function scheduleFollowUp(habitId, minutes) {
    if (!minutes || minutes <= 0) return;
    pendingFollowUps.set(habitId, Date.now() + minutes * 60 * 1000);
  }

  function checkDueAlarms() {
    const now = new Date();
    const tk = todayKey(now);
    const hm = timeKey(now);

    // 1. Check scheduled reminders
    for (const habit of state.habits) {
      if (!isHabitScheduledOn(habit, now)) continue;
      const entry = getLog(tk, habit.id);
      if (isEntryComplete(habit, entry)) continue;

      for (const t of getTodayAlarmTimes(habit)) {
        if (t === hm) {
          const alarmKey = `${tk}|${habit.id}|${t}`;
          if (!state.firedAlarms[alarmKey]) {
            state.firedAlarms[alarmKey] = true;
            saveState();
            if (document.getElementById('alarm-overlay').hidden) {
              triggerAlarm(habit, false);
            }
          }
        }
      }
    }

    // 2. Check snooze / anti-dismiss follow-ups
    const nowMs = Date.now();
    for (const [habitId, dueMs] of pendingFollowUps.entries()) {
      if (nowMs >= dueMs) {
        pendingFollowUps.delete(habitId);
        const habit = state.habits.find(h => h.id === habitId);
        const entry = getLog(tk, habitId);
        if (habit && !isEntryComplete(habit, entry)) {
          if (document.getElementById('alarm-overlay').hidden) {
            triggerAlarm(habit, true);
          }
        }
      }
    }

    renderNextAlarmPill();
  }

  function getNextAlarmToday() {
    const now = new Date();
    const tk = todayKey(now);
    const currentMin = now.getHours() * 60 + now.getMinutes();
    let best = null;

    for (const habit of state.habits) {
      if (!isHabitScheduledOn(habit, now)) continue;
      const entry = getLog(tk, habit.id);
      if (isEntryComplete(habit, entry)) continue;
      for (const t of getTodayAlarmTimes(habit)) {
        const [h, m] = t.split(':').map(Number);
        const total = h * 60 + m;
        if (total > currentMin && (!best || total < best.total)) {
          best = { total, time: t, title: habit.title };
        }
      }
    }
    return best;
  }

  function renderNextAlarmPill() {
    const pill = document.getElementById('next-alarm-pill');
    if (!pill) return;
    const next = getNextAlarmToday();
    if (!next) {
      pill.hidden = true;
      return;
    }
    pill.hidden = false;
    pill.textContent = `Next: ${formatDisplayTime(next.time)}`;
  }

  // ---------- Focus Micro-Timer ----------
  function openTimer(habitId) {
    const habit = state.habits.find(h => h.id === habitId);
    if (!habit) return;
    stopTimer();
    const mins = state.settings.lowEnergyMode ? 2 : Math.max(1, Number(habit.duration) || 10);
    timerState.habitId = habitId;
    timerState.totalSec = mins * 60;
    timerState.remainingSec = mins * 60;
    timerState.running = true;

    document.getElementById('timer-habit-title').textContent = habit.title;
    document.getElementById('timer-habit-cue').textContent = state.settings.lowEnergyMode && habit.mini
      ? `Mini version: ${habit.mini}`
      : (habit.anchor || 'Just focus until the soft chime.');
    document.getElementById('btn-timer-mini').hidden = false;
    document.getElementById('btn-timer-toggle').textContent = 'Pause';
    document.getElementById('timer-overlay').hidden = false;

    const ring = document.getElementById('timer-ring-progress');
    ring.style.strokeDasharray = `${RING_CIRCUMFERENCE}`;
    updateTimerUI();

    ensureAudioContext();
    timerState.intervalId = setInterval(() => {
      if (!timerState.running) return;
      timerState.remainingSec = Math.max(0, timerState.remainingSec - 1);
      updateTimerUI();
      if (timerState.remainingSec === 0) {
        stopTimer();
        playRewardChime();
        completeHabit(timerState.habitId, state.settings.lowEnergyMode ? 'mini' : 'done');
        document.getElementById('timer-overlay').hidden = true;
      }
    }, 1000);
  }

  function updateTimerUI() {
    const mins = Math.floor(timerState.remainingSec / 60);
    const secs = timerState.remainingSec % 60;
    document.getElementById('timer-display').textContent = `${pad(mins)}:${pad(secs)}`;
    const fraction = timerState.totalSec > 0 ? timerState.remainingSec / timerState.totalSec : 0;
    const offset = RING_CIRCUMFERENCE * (1 - fraction);
    document.getElementById('timer-ring-progress').style.strokeDashoffset = `${offset}`;
  }

  function stopTimer() {
    clearInterval(timerState.intervalId);
    timerState.intervalId = null;
    timerState.running = false;
  }

  // ---------- Habit Completion ----------
  function completeHabit(habitId, status = 'done', reason = '') {
    const tk = todayKey();
    const habit = state.habits.find(h => h.id === habitId);
    const target = getDailyTarget(habit);
    const existing = getLog(tk, habitId);
    const currentCount = getLogCount(existing);
    pendingFollowUps.delete(habitId);

    if (status === 'undo') {
      if (existing && existing.status !== 'skipped' && currentCount > 1) {
        setLog(tk, habitId, { status: existing.status, count: currentCount - 1 });
        showToast(`Stepped back to ${currentCount - 1}/${target}.`);
      } else {
        setLog(tk, habitId, null);
        showToast('Marked back as pending.');
      }
    } else if (status === 'skipped') {
      setLog(tk, habitId, reason ? { status, reason, count: 0 } : { status, count: 0 });
      showToast(`Skipped (${reason || 'no pressure'}).`);
    } else {
      const nextCount = Math.min(target, currentCount + 1);
      const nextStatus = status === 'mini' && existing?.status === 'done' ? 'done' : status;
      setLog(tk, habitId, { status: nextStatus, count: nextCount });
      lastCompletedHabitId = habitId;
      playRewardChime();
      if (target > 1 && nextCount < target) {
        showToast(`Logged ${nextCount}/${target} for today!`);
      } else if (nextStatus === 'mini') {
        showToast('Mini version counts! Momentum kept alive.');
      } else {
        showToast(target > 1 ? `All ${target}/${target} done today!` : 'Nice! Full win logged.');
      }
    }
    renderAll();
  }

  // ---------- ICS Calendar Export ----------
  function exportHabitToICS(habit) {
    const mode = habit.reminderMode || 'fixed';
    const todayTimes = getTodayAlarmTimes(habit);
    const firstTime = mode === 'fixed'
      ? ((habit.times && habit.times[0]) || '09:00')
      : (todayTimes[0] || habit.windowStart || '09:00');
    const [hh, mm] = firstTime.split(':').map(Number);
    const start = new Date();
    start.setHours(hh, mm, 0, 0);
    if (start.getTime() < Date.now() - 60000) {
      start.setDate(start.getDate() + 1);
    }
    const end = new Date(start.getTime() + (Math.max(5, Number(habit.duration) || 15)) * 60000);

    const fmtLocal = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`;

    let rrule = 'FREQ=DAILY';
    if (habit.freq === 'days' && habit.days?.length) {
      rrule = `FREQ=WEEKLY;BYDAY=${habit.days.map(d => DAY_ICAL[d]).join(',')}`;
    } else if (habit.freq === 'weekly') {
      rrule = 'FREQ=DAILY';
    }
    if (habit.endDate) {
      const ed = habit.endDate.replace(/-/g, '');
      rrule += `;UNTIL=${ed}T235959Z`;
    }

    const baseUrl = window.location.href.split('#')[0];
    const focusUrl = `${baseUrl}#focus=${encodeURIComponent(habit.id)}`;
    const descParts = [];
    if (habit.mini) descParts.push(`2-min fallback: ${habit.mini}`);
    if (habit.anchor) descParts.push(`Cue: ${habit.anchor}`);
    descParts.push(`Open Steady timer: ${focusUrl}`);
    const description = descParts.join('\\n');

    const alarmBlock = mode === 'none' ? [] : [
      'BEGIN:VALARM',
      'TRIGGER:PT0M',
      'ACTION:DISPLAY',
      `DESCRIPTION:Time for ${habit.title.replace(/[,;]/g, ' ')}`,
      'END:VALARM'
    ];

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Steady Resolution Accountant//EN',
      'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      `UID:${habit.id}@steady.local`,
      `DTSTAMP:${fmtLocal(new Date())}Z`,
      `DTSTART:${fmtLocal(start)}`,
      `DTEND:${fmtLocal(end)}`,
      `RRULE:${rrule}`,
      `SUMMARY:${habit.title.replace(/[,;]/g, ' ')}`,
      `DESCRIPTION:${description}`,
      `URL:${focusUrl}`,
      ...alarmBlock,
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');

    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${habit.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32) || 'habit'}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Calendar alert downloaded! Open it to add OS ringing.');
  }

  // ---------- Rendering ----------
  function renderHeader() {
    const titleEl = document.getElementById('page-title');
    const subEl = document.getElementById('header-subtitle');
    const now = new Date();
    const dateStr = now.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
    if (activeView === 'today') {
      titleEl.textContent = 'Today';
      subEl.textContent = dateStr;
    } else if (activeView === 'calendar') {
      titleEl.textContent = 'Calendar';
      subEl.textContent = 'Yearly completion & missed days';
    } else if (activeView === 'habits') {
      titleEl.textContent = 'Habits';
      subEl.textContent = `${state.habits.length} total • ${state.habits.filter(h => h.enabled).length} active`;
    } else {
      titleEl.textContent = 'Alarms';
      subEl.textContent = 'Sound, vibration & backup';
    }
  }

  function renderConsistency() {
    const { completed, expected } = computeWeeklyConsistency();
    document.getElementById('weekly-score').textContent = `${completed}/${expected}`;
    const msgEl = document.getElementById('consistency-message');
    if (expected === 0) {
      msgEl.textContent = 'Add a habit to start building consistency.';
    } else {
      const ratio = completed / expected;
      if (ratio >= 0.85) msgEl.textContent = 'Strong rhythm. Keep it light and steady.';
      else if (ratio >= 0.5) msgEl.textContent = 'Solid week—never miss twice beats perfection.';
      else msgEl.textContent = 'Reset gently. A 2-minute win counts today.';
    }

    const dotsWrap = document.getElementById('week-dots');
    const days = getLast7Days();
    const tk = todayKey();
    dotsWrap.innerHTML = days.map(d => {
      const dk = todayKey(d);
      const due = state.habits.filter(h => isHabitScheduledOn(h, d));
      let doneCount = 0;
      let miniCount = 0;
      for (const h of due) {
        const entry = getLog(dk, h.id);
        if (entry?.status === 'done') doneCount++;
        else if (entry?.status === 'mini') miniCount++;
      }
      let cls = 'week-dot';
      if (due.length > 0 && doneCount + miniCount >= due.length) {
        cls += miniCount > 0 && doneCount === 0 ? ' partial' : ' done';
      } else if (doneCount + miniCount > 0) {
        cls += ' partial';
      }
      if (dk === tk) cls += ' today';
      return `<div class="week-dot-col"><div class="${cls}" title="${dk}"></div><span class="week-day-label">${DAY_SHORT[d.getDay()]}</span></div>`;
    }).join('');
  }

  function renderToday() {
    renderConsistency();
    renderNextAlarmPill();

    const lowBtn = document.getElementById('btn-low-energy');
    lowBtn.setAttribute('aria-pressed', String(state.settings.lowEnergyMode));

    const tk = todayKey();
    const dueHabits = state.habits.filter(h => isHabitScheduledOn(h, new Date()));
    const listEl = document.getElementById('today-list');
    const emptyEl = document.getElementById('today-empty');

    if (dueHabits.length === 0) {
      listEl.innerHTML = '';
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;

    listEl.innerHTML = dueHabits.map(habit => {
      const entry = getLog(tk, habit.id);
      const status = entry?.status || 'pending';
      const dailyTarget = getDailyTarget(habit);
      const count = getLogCount(entry);
      const isComplete = isEntryComplete(habit, entry);
      const isSkipped = status === 'skipped';
      const isPartial = !isComplete && !isSkipped && count > 0;
      const weeklyWins = habit.freq === 'weekly' ? getHabitWeeklyWins(habit.id) : null;
      const cardClasses = ['habit-card'];
      if (isComplete && status === 'done') cardClasses.push('is-done');
      if (isComplete && status === 'mini') cardClasses.push('is-mini');
      if (isSkipped) cardClasses.push('is-skipped');
      if (lastCompletedHabitId === habit.id) cardClasses.push('just-completed');

      let badgeHtml = '';
      if (isComplete && status === 'done') badgeHtml = `<span class="status-badge done">${dailyTarget > 1 ? `${count}/${dailyTarget} Done` : 'Done'}</span>`;
      else if (isComplete && status === 'mini') badgeHtml = `<span class="status-badge mini">${dailyTarget > 1 ? `${count}/${dailyTarget} Mini` : 'Mini win'}</span>`;
      else if (isSkipped) badgeHtml = `<span class="status-badge skipped">Skipped${entry.reason ? ` · ${escapeHtml(entry.reason)}` : ''}</span>`;
      else if (dailyTarget > 1) badgeHtml = `<span class="status-badge">${count}/${dailyTarget} today</span>`;
      else if (habit.freq === 'weekly') badgeHtml = `<span class="status-badge">${weeklyWins}/${habit.weeklyTarget || 3} wk</span>`;

      const progressBarHtml = dailyTarget > 1 && !isSkipped ? `
        <div class="rep-progress" aria-label="Daily progress ${count} of ${dailyTarget}">
          <div class="rep-track"><div class="rep-fill ${status === 'mini' ? 'mini' : ''}" style="width:${Math.min(100, Math.round((count / dailyTarget) * 100))}%"></div></div>
          <span class="rep-label">${count}/${dailyTarget}</span>
        </div>
      ` : '';

      const doneLabel = dailyTarget > 1 ? `Done (+1)` : 'Done';
      const showMiniCallout = (state.settings.lowEnergyMode || !isComplete) && habit.mini;
      const mode = habit.reminderMode || 'fixed';
      const actionsHtml = (!isComplete && !isSkipped) ? `
        <div class="habit-actions">
          ${state.settings.lowEnergyMode && habit.mini
            ? `<button class="btn btn-amber-soft btn-mini" data-action="mini" data-id="${habit.id}" type="button">Mini win</button>
               <button class="btn btn-primary btn-done" data-action="timer" data-id="${habit.id}" type="button">2-min timer</button>`
            : `<button class="btn btn-primary btn-done" data-action="done" data-id="${habit.id}" type="button">${doneLabel}</button>
               <button class="btn btn-amber-soft btn-mini" data-action="mini" data-id="${habit.id}" type="button">Mini (2m)</button>`
          }
        </div>
        <div class="habit-sub-actions">
          <button class="link-btn accent" data-action="timer" data-id="${habit.id}" type="button">Start timer (${state.settings.lowEnergyMode ? 2 : habit.duration}m)</button>
          <div>
            ${isPartial ? `<button class="link-btn" data-action="undo" data-id="${habit.id}" type="button">Undo 1</button>` : ''}
            ${mode !== 'none' ? `<button class="link-btn" data-action="snooze" data-id="${habit.id}" type="button">Snooze 15m</button>` : ''}
            <button class="link-btn" data-action="skip" data-id="${habit.id}" type="button">Skip</button>
          </div>
        </div>
      ` : `
        <div class="habit-sub-actions">
          <span class="pause-tag">${isComplete && status === 'done' ? 'Full target logged' : isComplete && status === 'mini' ? 'Kept the chain warm' : 'No pressure—try again next time'}</span>
          <button class="link-btn" data-action="undo" data-id="${habit.id}" type="button">${dailyTarget > 1 && count > 1 ? 'Undo 1' : 'Undo'}</button>
        </div>
      `;

      return `
        <article class="${cardClasses.join(' ')}" role="listitem">
          <div class="habit-top">
            <div>
              <h3 class="habit-title">${escapeHtml(habit.title)}</h3>
              <p class="habit-meta">${escapeHtml(formatScheduleSummary(habit))}</p>
            </div>
            ${badgeHtml}
          </div>
          ${progressBarHtml}
          ${habit.anchor && !state.settings.lowEnergyMode ? `<p class="habit-anchor">${escapeHtml(habit.anchor)}</p>` : ''}
          ${showMiniCallout ? `<p class="habit-mini-callout">Mini: ${escapeHtml(habit.mini)}</p>` : ''}
          ${actionsHtml}
        </article>
      `;
    }).join('');

    lastCompletedHabitId = null;
  }

  function renderHabitsManage() {
    const listEl = document.getElementById('habits-manage-list');
    if (state.habits.length === 0) {
      listEl.innerHTML = `<div class="empty-state"><h2 class="empty-title">No habits yet</h2><p class="empty-copy">Tap below to add your first New Year's resolution habit.</p></div>`;
      return;
    }

    listEl.innerHTML = state.habits.map(habit => {
      const wins = getHabitWeeklyWins(habit.id);
      return `
        <article class="habit-card ${habit.enabled ? '' : 'is-skipped'}" role="listitem">
          <div class="habit-top">
            <div>
              <h3 class="habit-title">${escapeHtml(habit.title)}</h3>
              <p class="habit-meta">${escapeHtml(formatScheduleSummary(habit))}${habit.endDate ? ` • Until ${habit.endDate}` : ''}</p>
            </div>
            <span class="status-badge ${habit.enabled ? 'done' : ''}">${habit.enabled ? `${wins} wins/7d` : 'Paused'}</span>
          </div>
          ${habit.mini ? `<p class="habit-mini-callout">Mini: ${escapeHtml(habit.mini)}</p>` : ''}
          <div class="manage-actions">
            <button class="btn btn-secondary btn-sm" data-manage="edit" data-id="${habit.id}" type="button">Edit</button>
            <button class="btn btn-secondary btn-sm" data-manage="ics" data-id="${habit.id}" type="button">Calendar (.ics)</button>
            <button class="btn btn-ghost btn-sm" data-manage="toggle" data-id="${habit.id}" type="button">${habit.enabled ? 'Pause' : 'Resume'}</button>
          </div>
        </article>
      `;
    }).join('');
  }

  function renderSettings() {
    updateNotifStatusUI();
    document.getElementById('select-tone').value = state.settings.tone;
    document.getElementById('toggle-vibrate').checked = !!state.settings.vibrate;
    document.getElementById('toggle-rotating').checked = !!state.settings.rotatingPrompts;
    document.getElementById('select-followup').value = String(state.settings.followUpMinutes ?? 10);

    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
    document.getElementById('ios-install-hint').hidden = !(isIOS && !isStandalone);
  }

  // ---------- Calendar View ----------
  let calYear = new Date().getFullYear();
  let calMonth = new Date().getMonth(); // 0..11
  let calSelectedDate = todayKey();

  function parseDateKey(dk) {
    const [y, m, d] = dk.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function getScheduledHabitsForDate(date) {
    const dk = todayKey(date);
    return state.habits.filter(habit => {
      if (!habit.enabled && !getLog(dk, habit.id)) return false;
      if (habit.createdAt && dk < habit.createdAt && !getLog(dk, habit.id)) return false;
      if (habit.endDate && dk > habit.endDate) return false;
      if (habit.freq === 'daily') return true;
      if (habit.freq === 'days') return Array.isArray(habit.days) && habit.days.includes(date.getDay());
      if (habit.freq === 'weekly') return true;
      return true;
    });
  }

  function getDayCompletionStatus(date) {
    const dk = todayKey(date);
    const tk = todayKey();
    if (dk > tk) return { status: 'future', due: [], done: 0, total: 0 };
    const due = getScheduledHabitsForDate(date);
    if (due.length === 0) return { status: 'none', due: [], done: 0, total: 0 };
    let done = 0;
    for (const h of due) {
      if (isEntryComplete(h, getLog(dk, h.id))) done++;
    }
    return {
      status: done === due.length ? 'green' : 'red',
      due,
      done,
      total: due.length
    };
  }

  function renderCalendar() {
    const tk = todayKey();
    const todayDate = new Date();
    const maxYear = todayDate.getFullYear();

    document.getElementById('cal-year-label').textContent = String(calYear);
    document.getElementById('cal-missed-year').textContent = String(calYear);
    document.getElementById('btn-cal-next-year').disabled = calYear >= maxYear;

    const monthDate = new Date(calYear, calMonth, 1);
    document.getElementById('cal-month-label').textContent = monthDate.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    document.getElementById('btn-cal-next-month').disabled = calYear > maxYear || (calYear === maxYear && calMonth >= todayDate.getMonth());

    // Compute full-year totals and days missed per habit
    let greenTotal = 0;
    let redTotal = 0;
    const habitStats = new Map();
    for (const h of state.habits) {
      habitStats.set(h.id, { habit: h, missed: 0, completed: 0, scheduled: 0 });
    }

    const startOfYear = new Date(calYear, 0, 1);
    const endOfRange = calYear === maxYear ? todayDate : new Date(calYear, 11, 31);
    if (calYear <= maxYear) {
      for (let d = new Date(startOfYear); todayKey(d) <= todayKey(endOfRange); d.setDate(d.getDate() + 1)) {
        const res = getDayCompletionStatus(d);
        if (res.status === 'green') greenTotal++;
        else if (res.status === 'red') redTotal++;

        const dk = todayKey(d);
        for (const h of res.due) {
          const st = habitStats.get(h.id);
          if (!st) continue;
          st.scheduled++;
          if (isEntryComplete(h, getLog(dk, h.id))) st.completed++;
          else st.missed++;
        }
      }
    }

    document.getElementById('cal-green-total').textContent = String(greenTotal);
    document.getElementById('cal-red-total').textContent = String(redTotal);

    // Render month grid
    const firstWeekday = new Date(calYear, calMonth, 1).getDay();
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const cells = [];

    for (let i = 0; i < firstWeekday; i++) {
      cells.push('<div class="cal-cell is-empty" aria-hidden="true"></div>');
    }

    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(calYear, calMonth, day);
      const dk = todayKey(d);
      const res = getDayCompletionStatus(d);
      const classes = ['cal-cell'];
      if (res.status === 'future') classes.push('is-future');
      if (dk === tk) classes.push('is-today');
      if (dk === calSelectedDate) classes.push('is-selected');

      let dotHtml = '<span class="cal-dot-placeholder" aria-hidden="true"></span>';
      if (res.status === 'green') dotHtml = '<span class="cal-dot green" aria-label="All habits completed"></span>';
      else if (res.status === 'red') dotHtml = '<span class="cal-dot red" aria-label="Not all habits completed"></span>';

      const aria = res.total > 0
        ? `${dk}: ${res.done} of ${res.total} habits completed`
        : `${dk}: no habits scheduled`;

      cells.push(`<button type="button" class="${classes.join(' ')}" data-cal-date="${dk}" aria-label="${aria}"><span>${day}</span>${dotHtml}</button>`);
    }

    document.getElementById('cal-grid').innerHTML = cells.join('');

    // Render selected day details
    const detailCard = document.getElementById('cal-day-detail');
    if (calSelectedDate && calSelectedDate <= tk) {
      const selDate = parseDateKey(calSelectedDate);
      const res = getDayCompletionStatus(selDate);
      detailCard.hidden = false;
      document.getElementById('cal-detail-title').textContent = selDate.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
      const badgeEl = document.getElementById('cal-detail-badge');
      if (res.status === 'green') {
        badgeEl.className = 'status-badge done';
        badgeEl.textContent = `${res.done}/${res.total} done`;
      } else if (res.status === 'red') {
        badgeEl.className = 'status-badge red';
        badgeEl.textContent = `${res.done}/${res.total} done`;
      } else {
        badgeEl.className = 'status-badge';
        badgeEl.textContent = 'No habits';
      }

      const listEl = document.getElementById('cal-detail-list');
      if (res.due.length === 0) {
        listEl.innerHTML = '<p class="card-copy">No habits were scheduled for this day.</p>';
      } else {
        listEl.innerHTML = res.due.map(h => {
          const entry = getLog(calSelectedDate, h.id);
          const complete = isEntryComplete(h, entry);
          const target = getDailyTarget(h);
          const count = getLogCount(entry);
          let statusBadge = '<span class="status-badge red">Missed</span>';
          if (complete && entry?.status === 'mini') statusBadge = '<span class="status-badge mini">Mini win</span>';
          else if (complete) statusBadge = '<span class="status-badge done">Done</span>';
          else if (entry?.status === 'skipped') statusBadge = `<span class="status-badge red">Skipped${entry.reason ? ` · ${escapeHtml(entry.reason)}` : ''}</span>`;
          else if (count > 0 && target > 1) statusBadge = `<span class="status-badge red">${count}/${target}</span>`;
          return `<div class="cal-detail-row"><span class="cal-detail-name">${escapeHtml(h.title)}</span>${statusBadge}</div>`;
        }).join('');
      }
    } else {
      detailCard.hidden = true;
    }

    // Render days missed per habit list
    const missedEl = document.getElementById('cal-missed-list');
    const sorted = Array.from(habitStats.values()).sort((a, b) => b.missed - a.missed || b.scheduled - a.scheduled);
    if (sorted.length === 0) {
      missedEl.innerHTML = '<p class="card-copy">Add a habit to start tracking yearly consistency.</p>';
    } else {
      missedEl.innerHTML = sorted.map(({ habit, missed, completed, scheduled }) => {
        const badgeCls = missed === 0 ? 'status-badge done' : 'status-badge red';
        const badgeTxt = `${missed} ${missed === 1 ? 'day' : 'days'} missed`;
        const metaTxt = scheduled === 0
          ? 'No scheduled days yet this year'
          : `${completed}/${scheduled} completed (${Math.round((completed / scheduled) * 100)}%)`;
        return `
          <div class="cal-missed-row">
            <div class="cal-missed-info">
              <p class="cal-missed-title">${escapeHtml(habit.title)}</p>
              <p class="cal-missed-meta">${metaTxt}</p>
            </div>
            <span class="${badgeCls}">${badgeTxt}</span>
          </div>
        `;
      }).join('');
    }
  }

  function renderAll() {
    renderHeader();
    if (activeView === 'today') renderToday();
    if (activeView === 'calendar') renderCalendar();
    if (activeView === 'habits') renderHabitsManage();
    if (activeView === 'settings') renderSettings();
  }

  function switchView(viewName) {
    activeView = viewName;
    document.querySelectorAll('.view').forEach(v => {
      const match = v.id === `view-${viewName}`;
      v.hidden = !match;
      v.classList.toggle('active', match);
    });
    document.querySelectorAll('.nav-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    renderAll();
  }

  // ---------- Habit Modal ----------
  let formFreq = 'daily';
  let formDays = new Set([1, 2, 3, 4, 5]);
  let formTimes = ['09:00'];
  let formReminderMode = 'fixed';

  function renderTimeInputs() {
    const wrap = document.getElementById('times-list');
    wrap.innerHTML = formTimes.map((t, i) => `
      <div class="time-row">
        <input type="time" value="${escapeHtml(t)}" data-time-index="${i}" ${formReminderMode === 'fixed' ? 'required' : ''} />
        ${formTimes.length > 1 ? `<button type="button" class="icon-btn" data-remove-time="${i}" aria-label="Remove time">&times;</button>` : ''}
      </div>
    `).join('');
  }

  function syncFreqUI() {
    document.querySelectorAll('#freq-segmented .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.freq === formFreq);
    });
    document.getElementById('days-picker').hidden = formFreq !== 'days';
    document.getElementById('weekly-target-wrap').hidden = formFreq !== 'weekly';
    document.querySelectorAll('#weekday-pills .day-pill').forEach(pill => {
      pill.classList.toggle('active', formDays.has(Number(pill.dataset.day)));
    });
  }

  function syncReminderUI() {
    document.querySelectorAll('#reminder-segmented .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.reminder === formReminderMode);
    });
    document.getElementById('reminder-fixed-wrap').hidden = formReminderMode !== 'fixed';
    document.getElementById('reminder-random-wrap').hidden = formReminderMode !== 'random';
    document.getElementById('reminder-none-hint').hidden = formReminderMode !== 'none';
    renderTimeInputs();
  }

  function openHabitModal(habitId = null) {
    const modal = document.getElementById('habit-modal');
    const isEdit = Boolean(habitId);
    const habit = isEdit ? state.habits.find(h => h.id === habitId) : null;

    document.getElementById('habit-modal-title').textContent = isEdit ? 'Edit habit' : 'New habit';
    document.getElementById('habit-id').value = habit?.id || '';
    document.getElementById('habit-title').value = habit?.title || '';
    document.getElementById('habit-mini').value = habit?.mini || '';
    document.getElementById('habit-anchor').value = habit?.anchor || '';
    document.getElementById('habit-duration').value = habit?.duration ?? 15;
    document.getElementById('habit-end-date').value = habit?.endDate || '';
    document.getElementById('habit-weekly-target').value = habit?.weeklyTarget ?? 3;
    document.getElementById('habit-daily-target').value = habit?.dailyTarget ?? 1;
    document.getElementById('habit-window-start').value = habit?.windowStart || '09:00';
    document.getElementById('habit-window-end').value = habit?.windowEnd || '21:00';
    document.getElementById('habit-random-count').value = habit?.randomCount ?? (habit?.dailyTarget || 1);
    document.getElementById('btn-delete-habit').hidden = !isEdit;

    formFreq = habit?.freq || 'daily';
    formDays = new Set(habit?.days || [1, 2, 3, 4, 5]);
    formTimes = habit?.times?.length ? [...habit.times] : ['09:00'];
    formReminderMode = habit?.reminderMode || 'fixed';
    syncFreqUI();
    syncReminderUI();
    modal.hidden = false;
    setTimeout(() => document.getElementById('habit-title').focus(), 40);
  }

  function closeHabitModal() {
    document.getElementById('habit-modal').hidden = true;
  }

  // ---------- Event Bindings ----------
  function bindEvents() {
    // Bottom nav
    document.querySelectorAll('.nav-btn').forEach(btn => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    // Calendar navigation & day selection
    document.getElementById('btn-cal-prev-year').addEventListener('click', () => {
      calYear -= 1;
      calSelectedDate = `${calYear}-${pad(calMonth + 1)}-01`;
      renderCalendar();
    });
    document.getElementById('btn-cal-next-year').addEventListener('click', () => {
      const now = new Date();
      if (calYear < now.getFullYear()) {
        calYear += 1;
        if (calYear === now.getFullYear() && calMonth > now.getMonth()) {
          calMonth = now.getMonth();
        }
        calSelectedDate = calYear === now.getFullYear() ? todayKey() : `${calYear}-${pad(calMonth + 1)}-01`;
        renderCalendar();
      }
    });
    document.getElementById('btn-cal-prev-month').addEventListener('click', () => {
      if (calMonth === 0) {
        calYear -= 1;
        calMonth = 11;
      } else {
        calMonth -= 1;
      }
      renderCalendar();
    });
    document.getElementById('btn-cal-next-month').addEventListener('click', () => {
      const now = new Date();
      if (calYear > now.getFullYear() || (calYear === now.getFullYear() && calMonth >= now.getMonth())) return;
      if (calMonth === 11) {
        calYear += 1;
        calMonth = 0;
      } else {
        calMonth += 1;
      }
      renderCalendar();
    });
    document.getElementById('cal-grid').addEventListener('click', e => {
      const btn = e.target.closest('[data-cal-date]');
      if (!btn) return;
      calSelectedDate = btn.dataset.calDate;
      renderCalendar();
    });

    // Quick add buttons
    document.getElementById('btn-quick-add').addEventListener('click', () => openHabitModal());
    document.getElementById('btn-empty-add').addEventListener('click', () => openHabitModal());
    document.getElementById('btn-habits-add').addEventListener('click', () => openHabitModal());

    // Low energy mode
    document.getElementById('btn-low-energy').addEventListener('click', () => {
      state.settings.lowEnergyMode = !state.settings.lowEnergyMode;
      saveState();
      renderToday();
      showToast(state.settings.lowEnergyMode ? 'Low-energy mode on: mini versions first.' : 'Back to full habit view.');
    });

    // Today list actions
    document.getElementById('today-list').addEventListener('click', e => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === 'done') completeHabit(id, 'done');
      else if (action === 'mini') completeHabit(id, 'mini');
      else if (action === 'undo') completeHabit(id, 'undo');
      else if (action === 'timer') openTimer(id);
      else if (action === 'snooze') {
        scheduleFollowUp(id, 15);
        showToast('Snoozed for 15 min (keep app open or use .ics).');
      } else if (action === 'skip') {
        skipTargetHabitId = id;
        document.getElementById('skip-modal').hidden = false;
      }
    });

    // Manage list actions
    document.getElementById('habits-manage-list').addEventListener('click', e => {
      const btn = e.target.closest('[data-manage]');
      if (!btn) return;
      const { manage, id } = btn.dataset;
      const habit = state.habits.find(h => h.id === id);
      if (!habit) return;
      if (manage === 'edit') openHabitModal(id);
      else if (manage === 'ics') exportHabitToICS(habit);
      else if (manage === 'toggle') {
        habit.enabled = !habit.enabled;
        saveState();
        renderAll();
        showToast(habit.enabled ? 'Habit resumed.' : 'Habit paused.');
      }
    });

    // Habit modal
    document.getElementById('btn-close-habit-modal').addEventListener('click', closeHabitModal);
    document.getElementById('btn-cancel-habit').addEventListener('click', closeHabitModal);
    document.getElementById('habit-modal').addEventListener('click', e => {
      if (e.target.id === 'habit-modal') closeHabitModal();
    });

    document.querySelectorAll('#freq-segmented .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        formFreq = btn.dataset.freq;
        syncFreqUI();
      });
    });

    document.querySelectorAll('#reminder-segmented .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        formReminderMode = btn.dataset.reminder;
        syncReminderUI();
      });
    });

    document.querySelectorAll('#weekday-pills .day-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        const d = Number(pill.dataset.day);
        if (formDays.has(d)) formDays.delete(d);
        else formDays.add(d);
        syncFreqUI();
      });
    });

    document.getElementById('times-list').addEventListener('input', e => {
      if (e.target.dataset.timeIndex !== undefined) {
        formTimes[Number(e.target.dataset.timeIndex)] = e.target.value;
      }
    });

    document.getElementById('times-list').addEventListener('click', e => {
      if (e.target.dataset.removeTime !== undefined) {
        formTimes.splice(Number(e.target.dataset.removeTime), 1);
        renderTimeInputs();
      }
    });

    document.getElementById('btn-add-time').addEventListener('click', () => {
      formTimes.push('17:00');
      renderTimeInputs();
    });

    document.getElementById('habit-form').addEventListener('submit', e => {
      e.preventDefault();
      const id = document.getElementById('habit-id').value;
      const cleanTimes = formTimes.filter(Boolean).sort();
      const payload = {
        title: document.getElementById('habit-title').value.trim(),
        mini: document.getElementById('habit-mini').value.trim(),
        anchor: document.getElementById('habit-anchor').value.trim(),
        duration: Math.max(1, Number(document.getElementById('habit-duration').value) || 15),
        endDate: document.getElementById('habit-end-date').value,
        freq: formFreq,
        days: Array.from(formDays),
        dailyTarget: Math.max(1, Math.min(20, Number(document.getElementById('habit-daily-target').value) || 1)),
        weeklyTarget: Math.max(1, Math.min(7, Number(document.getElementById('habit-weekly-target').value) || 3)),
        reminderMode: formReminderMode,
        times: cleanTimes.length ? cleanTimes : ['09:00'],
        windowStart: document.getElementById('habit-window-start').value || '09:00',
        windowEnd: document.getElementById('habit-window-end').value || '21:00',
        randomCount: Math.max(1, Math.min(12, Number(document.getElementById('habit-random-count').value) || 1))
      };
      if (!payload.title) return;
      if (id) {
        const existing = state.habits.find(h => h.id === id);
        if (existing) Object.assign(existing, payload);
        // Clear cached random times for today so updated window/count takes effect immediately
        const tk = todayKey();
        if (state.dailyRandomTimes?.[tk]?.[id]) {
          delete state.dailyRandomTimes[tk][id];
        }
        showToast('Habit updated.');
      } else {
        state.habits.unshift({ id: uid(), enabled: true, createdAt: todayKey(), ...payload });
        showToast(payload.reminderMode === 'none' ? 'Habit added!' : 'Habit added! You can export a .ics alarm in Habits.');
      }
      saveState();
      closeHabitModal();
      renderAll();
    });

    document.getElementById('btn-delete-habit').addEventListener('click', () => {
      const id = document.getElementById('habit-id').value;
      state.habits = state.habits.filter(h => h.id !== id);
      saveState();
      closeHabitModal();
      renderAll();
      showToast('Habit removed.');
    });

    // Skip modal
    document.getElementById('btn-close-skip-modal').addEventListener('click', () => {
      document.getElementById('skip-modal').hidden = true;
    });
    document.getElementById('skip-modal').addEventListener('click', e => {
      if (e.target.id === 'skip-modal') document.getElementById('skip-modal').hidden = true;
    });
    document.getElementById('reason-grid').addEventListener('click', e => {
      const btn = e.target.closest('[data-reason]');
      if (!btn || !skipTargetHabitId) return;
      completeHabit(skipTargetHabitId, 'skipped', btn.dataset.reason);
      skipTargetHabitId = null;
      document.getElementById('skip-modal').hidden = true;
    });

    // Timer overlay
    document.getElementById('btn-close-timer').addEventListener('click', () => {
      stopTimer();
      document.getElementById('timer-overlay').hidden = true;
    });
    document.getElementById('btn-timer-toggle').addEventListener('click', e => {
      timerState.running = !timerState.running;
      e.target.textContent = timerState.running ? 'Pause' : 'Resume';
    });
    document.getElementById('btn-timer-plus').addEventListener('click', () => {
      timerState.totalSec += 60;
      timerState.remainingSec += 60;
      updateTimerUI();
    });
    document.getElementById('btn-timer-mini').addEventListener('click', () => {
      const id = timerState.habitId;
      stopTimer();
      document.getElementById('timer-overlay').hidden = true;
      if (id) completeHabit(id, 'mini');
    });
    document.getElementById('btn-timer-finish').addEventListener('click', () => {
      const id = timerState.habitId;
      stopTimer();
      document.getElementById('timer-overlay').hidden = true;
      if (id) completeHabit(id, 'done');
    });

    // Alarm overlay
    document.getElementById('btn-alarm-start').addEventListener('click', () => {
      const id = currentAlarmHabitId;
      closeAlarmOverlay();
      if (id && id !== '__test__') openTimer(id);
    });
    document.getElementById('btn-alarm-done').addEventListener('click', () => {
      const id = currentAlarmHabitId;
      closeAlarmOverlay();
      if (id && id !== '__test__') completeHabit(id, 'done');
    });
    document.getElementById('btn-alarm-mini').addEventListener('click', () => {
      const id = currentAlarmHabitId;
      closeAlarmOverlay();
      if (id && id !== '__test__') completeHabit(id, 'mini');
    });
    document.getElementById('btn-alarm-snooze').addEventListener('click', () => {
      const id = currentAlarmHabitId;
      closeAlarmOverlay();
      if (id && id !== '__test__') {
        scheduleFollowUp(id, 15);
        showToast('Snoozed 15 minutes.');
      }
    });
    document.getElementById('btn-alarm-dismiss').addEventListener('click', () => {
      const id = currentAlarmHabitId;
      closeAlarmOverlay();
      if (id && id !== '__test__' && state.settings.followUpMinutes > 0) {
        scheduleFollowUp(id, state.settings.followUpMinutes);
        showToast(`I'll gently check back in ${state.settings.followUpMinutes} min.`);
      }
    });

    // Settings
    document.getElementById('btn-enable-notifs').addEventListener('click', requestNotificationPermission);
    document.getElementById('btn-test-alarm').addEventListener('click', () => {
      ensureAudioContext();
      triggerAlarm({
        id: '__test__',
        title: 'Test alarm ring',
        mini: 'Tap any button below to stop',
        anchor: 'Sound & vibration check'
      }, false);
    });
    document.getElementById('select-tone').addEventListener('change', e => {
      state.settings.tone = e.target.value;
      saveState();
      playToneOnce(e.target.value);
    });
    document.getElementById('toggle-vibrate').addEventListener('change', e => {
      state.settings.vibrate = e.target.checked;
      saveState();
      if (e.target.checked && navigator.vibrate) navigator.vibrate([80, 60, 80]);
    });
    document.getElementById('toggle-rotating').addEventListener('change', e => {
      state.settings.rotatingPrompts = e.target.checked;
      saveState();
    });
    document.getElementById('select-followup').addEventListener('change', e => {
      state.settings.followUpMinutes = Number(e.target.value);
      saveState();
    });
    document.getElementById('toggle-theme').addEventListener('change', e => {
      state.settings.theme = e.target.checked ? 'dark' : 'light';
      saveState();
      applyTheme();
    });

    // Backup export / import
    document.getElementById('btn-export-json').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `steady-backup-${todayKey()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('Backup exported.');
    });

    document.getElementById('input-import-json').addEventListener('change', async e => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed.habits)) throw new Error('Invalid');
        state = {
          ...defaultState(),
          ...parsed,
          settings: { ...defaultState().settings, ...(parsed.settings || {}) }
        };
        saveState();
        applyTheme();
        renderAll();
        showToast('Backup restored!');
      } catch {
        showToast('Could not read that backup file.');
      }
      e.target.value = '';
    });

    // PWA install prompt
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      deferredInstallPrompt = e;
      document.getElementById('btn-install-pwa').hidden = false;
    });

    document.getElementById('btn-install-pwa').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      document.getElementById('btn-install-pwa').hidden = true;
    });

    // Foreground resume check
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        checkDueAlarms();
        renderAll();
      }
    });
  }

  // ---------- Deep Link (#focus=habitId) ----------
  function handleDeepLink() {
    const hash = window.location.hash;
    if (hash.startsWith('#focus=')) {
      const habitId = decodeURIComponent(hash.slice(7));
      if (state.habits.some(h => h.id === habitId)) {
        setTimeout(() => openTimer(habitId), 150);
      }
    }
  }

  // ---------- Service Worker ----------
  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  // ---------- Boot ----------
  applyTheme();
  bindEvents();
  renderAll();
  registerServiceWorker();
  handleDeepLink();
  setInterval(checkDueAlarms, 10000);
})();
