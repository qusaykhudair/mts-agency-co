/* MTS Agency — brand homepage interactions (top navigation, mobile menu, product tabs). */
(() => {
  'use strict';

  /* ---------- Top navigation ---------- */
  const nav = document.querySelector('[data-snav]');
  if (nav) {
    const onScroll = () => nav.classList.toggle('is-scrolled', window.scrollY > 8);
    // First read after the browser has laid out the page, so loading does not force an extra layout.
    requestAnimationFrame(onScroll);
    window.addEventListener('scroll', onScroll, { passive: true });

    const toggle = nav.querySelector('[data-snav-toggle]');
    const sheet = nav.querySelector('[data-snav-sheet]');
    if (toggle && sheet) {
      const setOpen = (open) => {
        sheet.hidden = !open;
        nav.classList.toggle('is-open', open);
        toggle.setAttribute('aria-expanded', String(open));
        const icon = toggle.querySelector('i');
        if (icon) icon.className = open ? 'fa-solid fa-xmark' : 'fa-solid fa-bars';
      };
      toggle.addEventListener('click', () => setOpen(sheet.hidden));
      sheet.addEventListener('click', (e) => {
        if (e.target.closest('a')) setOpen(false);
      });
      document.addEventListener('click', (e) => {
        if (!sheet.hidden && !nav.contains(e.target)) setOpen(false);
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !sheet.hidden) {
          setOpen(false);
          toggle.focus();
        }
      });
      window.addEventListener('resize', () => {
        if (!sheet.hidden && window.innerWidth >= 1024) setOpen(false);
      });
    }
  }

  /* ---------- Product tabs ---------- */
  document.querySelectorAll('.h-tabs[role="tablist"]').forEach((list) => {
    const section = list.closest('section') || document;
    const tabs = Array.from(list.querySelectorAll('[data-tab]'));
    const select = (tab, focus) => {
      tabs.forEach((t) => {
        const on = t === tab;
        t.classList.toggle('is-on', on);
        t.setAttribute('aria-selected', String(on));
        t.tabIndex = on ? 0 : -1;
      });
      section.querySelectorAll('[data-tab-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.tabPanel !== tab.dataset.tab;
      });
      if (focus) tab.focus();
    };
    tabs.forEach((tab, i) => {
      const panel = section.querySelector(`[data-tab-panel="${tab.dataset.tab}"]`);
      if (panel) {
        tab.id = tab.id || `h-tab-${tab.dataset.tab}`;
        panel.id = panel.id || `h-panel-${tab.dataset.tab}`;
        tab.setAttribute('aria-controls', panel.id);
        panel.setAttribute('aria-labelledby', tab.id);
      }
      tab.tabIndex = tab.classList.contains('is-on') ? 0 : -1;
      tab.addEventListener('click', () => select(tab, false));
      tab.addEventListener('keydown', (e) => {
        // Arrow keys follow the visual (right-to-left) order.
        const step = { ArrowLeft: 1, ArrowRight: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        select(tabs[(i + step + tabs.length) % tabs.length], true);
      });
    });
  });

  /* ---------- Custom Platform Explainer Video Player ---------- */
  const formatTime = (sec) => {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const total = Math.floor(sec);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  document.querySelectorAll('[data-video-player]').forEach((root) => {
    const video = root.querySelector('[data-vp-video]');
    const overlay = root.querySelector('[data-vp-overlay]');
    const bar = root.querySelector('[data-vp-bar]');
    const heroPlay = root.querySelector('[data-vp-hero-play]');
    const toggleBtn = root.querySelector('[data-vp-toggle]');
    const seek = root.querySelector('[data-vp-seek]');
    const timeEl = root.querySelector('[data-vp-time]');
    const durBadge = root.querySelector('[data-vp-dur]');
    const speedBtn = root.querySelector('[data-vp-speed]');
    const muteBtn = root.querySelector('[data-vp-mute]');
    const volRange = root.querySelector('[data-vp-vol]');
    const fsBtn = root.querySelector('[data-vp-fs]');
    if (!video || !overlay || !bar) return;

    // Progressive enhancement: replace native controls once custom UI initializes.
    video.controls = false;
    overlay.hidden = false;
    bar.hidden = false;

    const speeds = [1, 1.25, 1.5, 2];
    let speedIdx = 0;
    let started = false;
    let seeking = false;
    let hideTimer = null;

    const updateTime = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const cur = started ? video.currentTime : 0;
      const pct = dur ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      if (!seeking && seek) {
        seek.value = dur ? String(Math.round((cur / dur) * 1000)) : '0';
        seek.style.setProperty('--vp-pct', `${pct}%`);
      }
      if (timeEl) timeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
    };

    const syncState = () => {
      const playing = !video.paused && !video.ended;
      root.classList.toggle('is-playing', playing);
      root.classList.toggle('is-paused', !playing && started);
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-label', playing ? 'إيقاف مؤقت' : 'تشغيل');
        const ic = toggleBtn.querySelector('i');
        if (ic) ic.className = playing ? 'fa-solid fa-pause' : 'fa-solid fa-play';
      }
      if (muteBtn) {
        const muted = video.muted || video.volume === 0;
        muteBtn.setAttribute('aria-label', muted ? 'تفعيل الصوت' : 'كتم الصوت');
        const ic = muteBtn.querySelector('i');
        if (ic) ic.className = muted ? 'fa-solid fa-volume-xmark' : 'fa-solid fa-volume-high';
      }
      if (volRange) {
        const v = video.muted ? 0 : video.volume;
        volRange.value = String(v);
        volRange.style.setProperty('--vp-vol', `${Math.round(v * 100)}%`);
      }
      if (fsBtn) {
        const inFs = document.fullscreenElement === root;
        fsBtn.setAttribute('aria-label', inFs ? 'إنهاء ملء الشاشة' : 'ملء الشاشة');
        const ic = fsBtn.querySelector('i');
        if (ic) ic.className = inFs ? 'fa-solid fa-compress' : 'fa-solid fa-expand';
      }
    };

    const bumpBar = () => {
      root.classList.add('show-bar');
      clearTimeout(hideTimer);
      if (!video.paused && !video.ended) {
        hideTimer = setTimeout(() => root.classList.remove('show-bar'), 2400);
      }
    };

    const startPlay = () => {
      if (!started) {
        started = true;
        if (video.currentTime > 0 && video.currentTime < 1.5) video.currentTime = 0;
      }
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    };

    const togglePlay = () => {
      if (video.paused || video.ended) startPlay();
      else video.pause();
    };

    heroPlay && heroPlay.addEventListener('click', togglePlay);
    toggleBtn && toggleBtn.addEventListener('click', togglePlay);
    video.addEventListener('click', () => {
      togglePlay();
      bumpBar();
    });
    video.addEventListener('dblclick', () => fsBtn && fsBtn.click());

    if (root.id) {
      document.querySelectorAll(`[data-vp-trigger="${root.id}"]`).forEach((btn) => {
        btn.addEventListener('click', () => {
          root.scrollIntoView({ behavior: 'smooth', block: 'center' });
          startPlay();
          bumpBar();
        });
      });
    }

    video.addEventListener('loadedmetadata', () => {
      if (durBadge && Number.isFinite(video.duration) && video.duration > 0) {
        durBadge.textContent = formatTime(video.duration);
        durBadge.hidden = false;
      }
      updateTime();
    });
    video.addEventListener('timeupdate', updateTime);
    video.addEventListener('play', () => {
      started = true;
      syncState();
      bumpBar();
    });
    video.addEventListener('pause', () => {
      syncState();
      root.classList.add('show-bar');
    });
    video.addEventListener('ended', () => {
      syncState();
      root.classList.add('show-bar');
    });
    video.addEventListener('volumechange', syncState);

    seek && seek.addEventListener('input', () => {
      seeking = true;
      started = true;
      const pct = Number(seek.value) / 10;
      seek.style.setProperty('--vp-pct', `${pct}%`);
      if (Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = (Number(seek.value) / 1000) * video.duration;
        if (timeEl) timeEl.textContent = `${formatTime(video.currentTime)} / ${formatTime(video.duration)}`;
      }
    });
    seek && seek.addEventListener('change', () => {
      seeking = false;
      bumpBar();
    });

    speedBtn && speedBtn.addEventListener('click', () => {
      speedIdx = (speedIdx + 1) % speeds.length;
      const rate = speeds[speedIdx];
      video.playbackRate = rate;
      speedBtn.textContent = `${rate}x`;
      bumpBar();
    });

    muteBtn && muteBtn.addEventListener('click', () => {
      if (video.muted || video.volume === 0) {
        video.muted = false;
        if (video.volume === 0) video.volume = 0.8;
      } else {
        video.muted = true;
      }
      bumpBar();
    });

    volRange && volRange.addEventListener('input', () => {
      const val = Number(volRange.value);
      video.volume = val;
      video.muted = val === 0;
      bumpBar();
    });

    fsBtn && fsBtn.addEventListener('click', () => {
      if (document.fullscreenElement === root) {
        document.exitFullscreen && document.exitFullscreen();
      } else if (root.requestFullscreen) {
        root.requestFullscreen().catch(() => {});
      } else if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      }
    });
    document.addEventListener('fullscreenchange', syncState);

    root.addEventListener('mousemove', bumpBar);
    root.addEventListener('touchstart', bumpBar, { passive: true });
    root.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      if (e.code === 'Space' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        togglePlay();
        bumpBar();
      } else if (e.key.toLowerCase() === 'm' && muteBtn) {
        e.preventDefault();
        muteBtn.click();
      } else if (e.key.toLowerCase() === 'f' && fsBtn) {
        e.preventDefault();
        fsBtn.click();
      } else if (e.key === 'ArrowRight' && Number.isFinite(video.duration)) {
        started = true;
        video.currentTime = Math.min(video.duration, video.currentTime + 5);
        bumpBar();
      } else if (e.key === 'ArrowLeft') {
        started = true;
        video.currentTime = Math.max(0, video.currentTime - 5);
        bumpBar();
      }
    });

    syncState();
    updateTime();
  });
})();
