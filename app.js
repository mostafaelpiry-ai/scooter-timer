(() => {
  'use strict';

  /* ------------------------------------------------------------------
     تخزين
     ------------------------------------------------------------------ */
  const K = { sessions: 'scooter.sessions.v1', history: 'scooter.history.v1' };

  /* ------------------------------------------------------------------
     مكان حساب الفلوس (جاهز للمرحلة الجاية)
     لو عايز تحسب إيجار بالساعة: خلي enabled = true وحدد hourlyRate.
     الدالة priceFor بترجع السعر بالجنيه، أو null لو الحساب مقفول.
     ------------------------------------------------------------------ */
  const PRICING = {
    enabled: false,
    hourlyRate: null,      // مثال: 20 (جنيه في الساعة)
    currency: 'ج.م',
    priceFor(elapsedMs) {
      if (!this.enabled || !this.hourlyRate) return null;
      const hours = elapsedMs / 3600000;
      return Math.round(hours * this.hourlyRate * 100) / 100;
    }
  };

  let sessions = [];
  let history = [];

  const load = () => {
    try { sessions = JSON.parse(localStorage.getItem(K.sessions) || '[]'); } catch { sessions = []; }
    try { history = JSON.parse(localStorage.getItem(K.history) || '[]'); } catch { history = []; }
    if (!Array.isArray(sessions)) sessions = [];
    if (!Array.isArray(history)) history = [];
  };
  const save = () => {
    try {
      localStorage.setItem(K.sessions, JSON.stringify(sessions));
      localStorage.setItem(K.history, JSON.stringify(history));
    } catch { /* مساحة ممتلئة أو وضع خاص */ }
  };

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  /* ------------------------------------------------------------------
     أدوات وقت
     ------------------------------------------------------------------ */
  const pad = n => String(n).padStart(2, '0');
  const fmtDur = ms => {
    ms = Math.max(0, ms);
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  };
  const fmtMin = ms => {
    const total = Math.round(ms / 60000);
    if (total < 60) return `${total} دقيقة`;
    const h = Math.floor(total / 60), m = total % 60;
    return m ? `${h} ساعة و${m} دقيقة` : `${h} ساعة`;
  };
  const clockFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' });
  const dateFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  const fmtClock = ts => clockFmt.format(new Date(ts));
  const fmtDate = ts => dateFmt.format(new Date(ts));

  /* ------------------------------------------------------------------
     عناصر الصفحة
     ------------------------------------------------------------------ */
  const $ = sel => document.querySelector(sel);
  const elSessions = $('#sessions');
  const elEmpty = $('#empty');
  const elHistory = $('#history');
  const elHistoryEmpty = $('#history-empty');
  const elLiveBadge = $('#live-badge');
  const elLiveCount = $('#live-count');
  const elSheet = $('#sheet');
  const elName = $('#in-name');
  const elDur = $('#in-dur');
  const elPresets = $('#presets');
  const elToast = $('#toast');
  const elAlarm = $('#alarm');
  const elAlarmWho = $('#alarm-who');
  const elAlarmOver = $('#alarm-over');
  const elAlarmExtra = $('#alarm-extra');
  const elAlarmFallback = $('#alarm-fallback');

  /* ------------------------------------------------------------------
     تنبيه الصوت والاهتزاز
     ------------------------------------------------------------------ */
  const alarm = {
    ctx: null,
    loops: new Map(),

    ensureCtx() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) this.ctx = new AC();
      }
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return this.ctx;
    },

    beep() {
      const ctx = this.ensureCtx();
      if (!ctx) return;
      const t0 = ctx.currentTime;
      [880, 1245].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const at = t0 + i * 0.19;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.42, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.17);
        osc.connect(gain).connect(ctx.destination);
        osc.start(at);
        osc.stop(at + 0.19);
      });
    },

    vibrate() {
      if (navigator.vibrate) navigator.vibrate([520, 220, 520, 220, 900]);
    },

    start(id) {
      if (this.loops.has(id)) return;
      this.beep();
      this.vibrate();
      const iv = setInterval(() => {
        this.beep();
        this.vibrate();
      }, 1900);
      this.loops.set(id, iv);
    },

    stop(id) {
      const iv = this.loops.get(id);
      if (iv) { clearInterval(iv); this.loops.delete(id); }
      if (navigator.vibrate) navigator.vibrate(0);
    },

    stopAll() {
      [...this.loops.keys()].forEach(id => this.stop(id));
    }
  };

  /* ------------------------------------------------------------------
     الشاشة تفضل صاحية (Wake Lock)
     ------------------------------------------------------------------ */
  let wakeLock = null;
  const anyRunning = () => sessions.length > 0;

  async function keepAwake() {
    if (!('wakeLock' in navigator) || !anyRunning()) return;
    try {
      if (wakeLock && !wakeLock.released) return;
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { /* المتصفح رفض، مفيش مشكلة */ }
  }

  function dropAwake() {
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  }

  /* ------------------------------------------------------------------
     حالة الجلسة
     ------------------------------------------------------------------ */
  const elapsedOf = (s, now) => Math.max(0, (now || Date.now()) - s.startedAt);
  const remainingOf = (s, now) => s.allowedMs - elapsedOf(s, now);
  const isOver = (s, now) => remainingOf(s, now) <= 0;

  /* ------------------------------------------------------------------
     الرسم
     ------------------------------------------------------------------ */
  const RING_C = 2 * Math.PI * 50;
  const cards = new Map();

  function sessionCard(s) {
    const art = document.createElement('article');
    art.className = 'card';
    art.dataset.id = s.id;

    art.innerHTML = `
      <div class="card-top">
        <div class="who">
          <h3 class="who-name"></h3>
          <p class="who-sub"></p>
        </div>
        <span class="pill"></span>
      </div>
      <div class="card-main">
        <div class="ring-wrap">
          <svg class="ring" viewBox="0 0 112 112" aria-hidden="true">
            <circle class="track" cx="56" cy="56" r="50"></circle>
            <circle class="bar" cx="56" cy="56" r="50"
              stroke-dasharray="${RING_C.toFixed(2)}" stroke-dashoffset="0"></circle>
          </svg>
          <div class="ring-center">
            <span class="ring-time">--:--</span>
            <span class="ring-label">الباقي</span>
          </div>
        </div>
        <div class="stats">
          <div class="stat"><span>المسموح</span><b class="st-allowed"></b></div>
          <div class="stat"><span>العدّي</span><b class="st-elapsed"></b></div>
          <div class="stat"><span>الفاضل</span><b class="st-left"></b></div>
        </div>
      </div>
      <div class="card-actions">
        <button class="btn-end" type="button">إنهاء الجلسة</button>
        <button class="btn-del" type="button" aria-label="حذف الجلسة">✕</button>
      </div>`;

    const refs = {
      el: art,
      name: art.querySelector('.who-name'),
      sub: art.querySelector('.who-sub'),
      pill: art.querySelector('.pill'),
      bar: art.querySelector('.bar'),
      time: art.querySelector('.ring-time'),
      label: art.querySelector('.ring-label'),
      allowed: art.querySelector('.st-allowed'),
      elapsed: art.querySelector('.st-elapsed'),
      left: art.querySelector('.st-left'),
      leftStat: art.querySelector('.st-left').parentElement,
      end: art.querySelector('.btn-end'),
      del: art.querySelector('.btn-del')
    };

    refs.end.addEventListener('click', () => endSession(s.id));
    refs.del.addEventListener('click', () => deleteSession(s.id));

    return refs;
  }

  function render() {
    elSessions.innerHTML = '';
    cards.clear();

    const sorted = [...sessions].sort((a, b) => b.startedAt - a.startedAt);
    sorted.forEach(s => {
      const refs = sessionCard(s);
      cards.set(s.id, refs);
      elSessions.appendChild(refs.el);
    });

    elEmpty.hidden = sessions.length > 0;
    const n = sessions.length;
    elLiveBadge.hidden = n === 0;
    elLiveCount.textContent = String(n);

    renderHistory();
    tick();
  }

  function renderHistory() {
    elHistory.innerHTML = '';
    elHistoryEmpty.hidden = history.length > 0;

    [...history].sort((a, b) => b.endedAt - a.endedAt).forEach(h => {
      const row = document.createElement('div');
      row.className = 'h-item';
      const price = PRICING.priceFor(h.elapsedMs);
      row.innerHTML = `
        <div class="h-main">
          <h3></h3>
          <p></p>
        </div>
        <div class="h-dur">
          <b></b>
          <small></small>
        </div>`;
      row.querySelector('h3').textContent = h.name || 'جلسة';
      row.querySelector('p').textContent = `${fmtDate(h.endedAt)} · المسموح ${fmtMin(h.allowedMs)}`;
      row.querySelector('b').textContent = fmtDur(h.elapsedMs);
      const small = row.querySelector('small');
      if (h.overMs > 0) {
        small.classList.add('over');
        small.textContent = `زيادة ${fmtDur(h.overMs)}`;
      } else {
        small.textContent = price != null ? `${price} ${PRICING.currency}` : 'في الوقت';
      }
      elHistory.appendChild(row);
    });
  }

  /* ------------------------------------------------------------------
     التحديث الحيّ
     ------------------------------------------------------------------ */
  function tick() {
    const now = Date.now();
    let overSession = null;

    sessions.forEach(s => {
      const refs = cards.get(s.id);
      if (!refs) return;

      const allowed = s.allowedMs;
      const elapsed = elapsedOf(s, now);
      const remaining = allowed - elapsed;
      const over = remaining <= 0;

      refs.name.textContent = s.name || 'جلسة';
      refs.sub.textContent = `بدأت ${fmtClock(s.startedAt)} · المسموح ${fmtMin(allowed)}`;
      refs.pill.textContent = over ? 'خلص الوقت' : 'شغالة';
      refs.pill.classList.toggle('over', over);
      refs.el.classList.toggle('is-over', over);

      refs.allowed.textContent = fmtDur(allowed);
      refs.elapsed.textContent = fmtDur(elapsed);
      refs.left.textContent = over ? '+' + fmtDur(-remaining) : fmtDur(remaining);
      refs.leftStat.classList.toggle('is-danger', over);

      if (over) {
        refs.time.textContent = '+' + fmtDur(-remaining);
        refs.label.textContent = 'وقت زيادة';
        refs.bar.style.stroke = 'var(--danger)';
        refs.bar.style.strokeDashoffset = '0';
      } else {
        const frac = Math.max(0, Math.min(1, remaining / allowed));
        refs.time.textContent = fmtDur(remaining);
        refs.label.textContent = 'الباقي';
        refs.bar.style.strokeDashoffset = String(RING_C * (1 - frac));
        refs.bar.style.stroke = frac > 0.5 ? 'var(--accent)' : frac > 0.25 ? 'var(--warn)' : '#FF7A45';
      }

      if (over && !s.alarmOff && !overSession) overSession = s;
      if (over && !s.alerted) { s.alerted = true; save(); }
    });

    // تنبيه الشاشة الحمراء
    const overList = sessions.filter(s => isOver(s, now) && !s.alarmOff);
    if (overList.length) {
      const main = overSession || overList[0];
      elAlarm.hidden = false;
      elAlarmWho.textContent = main.name || 'جلسة';
      elAlarmOver.textContent = '+' + fmtDur(elapsedOf(main, now) - main.allowedMs);
      const others = overList.length - 1;
      elAlarmExtra.hidden = others <= 0;
      elAlarmExtra.textContent = others > 0 ? `وفيه ${others} جلسة تانية خلص وقتها` : '';
      alarm.start(main.id);
    } else {
      if (!elAlarm.hidden) elAlarm.hidden = true;
      alarm.stopAll();
    }
  }

  /* ------------------------------------------------------------------
     الأحداث
     ------------------------------------------------------------------ */
  function showToast(msg) {
    elToast.textContent = msg;
    elToast.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { elToast.hidden = true; }, 2400);
  }

  function syncSheet() {
    const val = Number(elDur.value) || 0;
    elPresets.querySelectorAll('.chip').forEach(chip => {
      chip.classList.toggle('is-on', Number(chip.dataset.min) === val);
    });
  }

  function openSheet() {
    elName.value = '';
    elDur.value = '30';
    syncSheet();
    elSheet.hidden = false;
    setTimeout(() => elDur.focus({ preventScroll: true }), 60);
  }

  function closeSheet() { elSheet.hidden = true; }

  function startSession() {
    const minutes = Math.round(Number(elDur.value));
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
      showToast('حدد مدة من دقيقة لحد 24 ساعة');
      return;
    }
    const name = elName.value.trim().slice(0, 30);
    sessions.push({
      id: uid(),
      name: name || null,
      allowedMs: minutes * 60000,
      startedAt: Date.now(),
      alerted: false,
      alarmOff: false
    });
    save();
    closeSheet();
    render();
    keepAwake();
    showToast(`بدأت جلسة ${minutes} دقيقة`);
  }

  function endSession(id) {
    const s = sessions.find(x => x.id === id);
    if (!s) return;
    const endedAt = Date.now();
    const elapsedMs = elapsedOf(s, endedAt);
    history.push({
      id: s.id,
      name: s.name,
      allowedMs: s.allowedMs,
      startedAt: s.startedAt,
      endedAt,
      elapsedMs,
      overMs: Math.max(0, elapsedMs - s.allowedMs)
    });
    sessions = sessions.filter(x => x.id !== id);
    alarm.stop(id);
    save();
    render();
    if (!anyRunning()) dropAwake();
    showToast('الجلسة اتسجلت في السجل');
  }

  function deleteSession(id) {
    const s = sessions.find(x => x.id === id);
    if (!s) return;
    if (!confirm('تحذف الجلسة من غير ما تتسجل في السجل؟')) return;
    sessions = sessions.filter(x => x.id !== id);
    alarm.stop(id);
    save();
    render();
    if (!anyRunning()) dropAwake();
  }

  function setView(view) {
    document.querySelectorAll('.view').forEach(v => { v.hidden = true; });
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('is-active', t.dataset.view === view));
    $('#view-' + view).hidden = false;
    const fab = $('#btn-new');
    fab.hidden = view !== 'sessions';
  }

  /* ------------------------------------------------------------------
     ربط العناصر
     ------------------------------------------------------------------ */
  $('#btn-new').addEventListener('click', openSheet);
  $('#btn-start').addEventListener('click', startSession);
  elSheet.addEventListener('click', e => { if (e.target === elSheet) closeSheet(); });

  elPresets.addEventListener('click', e => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    elDur.value = chip.dataset.min;
    syncSheet();
  });
  elDur.addEventListener('input', syncSheet);
  $('#dur-plus').addEventListener('click', () => {
    elDur.value = String(Math.min(1440, (Number(elDur.value) || 0) + 5));
    syncSheet();
  });
  $('#dur-minus').addEventListener('click', () => {
    elDur.value = String(Math.max(1, (Number(elDur.value) || 0) - 5));
    syncSheet();
  });

  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => setView(t.dataset.view)));

  $('#btn-clear-history').addEventListener('click', () => {
    if (!history.length) return;
    if (!confirm('تمسح كل السجل؟')) return;
    history = [];
    save();
    renderHistory();
    showToast('السجل اتمسح');
  });

  // إيقاف التنبيه
  $('#alarm-stop').addEventListener('click', () => {
    sessions.forEach(s => { if (isOver(s)) s.alarmOff = true; });
    save();
    alarm.stopAll();
    elAlarm.hidden = true;
  });

  // فتح تطبيق Xiaomi Home
  const xiaomiLink = $('#alarm-xiaomi');
  xiaomiLink.addEventListener('click', () => {
    let left = false;
    const onHide = () => { left = true; };
    document.addEventListener('visibilitychange', onHide, { once: true });
    setTimeout(() => {
      document.removeEventListener('visibilitychange', onHide);
      if (!left && document.visibilityState === 'visible') elAlarmFallback.hidden = false;
    }, 1600);
  });

  // رجوع للصفحة: نعيد الشاشة الصاحية والتحديث
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      tick();
      if (anyRunning()) keepAwake();
    }
  });

  // أول لمسة: نفتح سياق الصوت لو المتصفح كان قافله
  document.addEventListener('pointerdown', () => {
    alarm.ensureCtx();
    if (sessions.some(s => isOver(s) && !s.alarmOff)) {
      sessions.filter(s => isOver(s) && !s.alarmOff).forEach(s => alarm.start(s.id));
    }
  }, { once: true });

  window.addEventListener('pagehide', () => save());

  /* ------------------------------------------------------------------
     التشغيل
     ------------------------------------------------------------------ */
  load();
  render();
  setInterval(tick, 250);
  if (anyRunning()) {
    keepAwake();
    // جلسة خلص وقتها والتطبيق كان مقفول: نبهه فورًا
    sessions.filter(s => isOver(s) && !s.alarmOff).forEach(s => alarm.start(s.id));
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
