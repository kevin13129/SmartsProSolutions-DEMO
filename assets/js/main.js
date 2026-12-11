/**
 * SMARTS PRO SOLUTIONS - GENERAL UI CONTROLLER
 * Handles slide-out mobile drawer, widescreen hero transitions,
 * scroll-reveal animations, service filtering, and UI polish.
 */

(function () {
  'use strict';

  // --- 0. Always Start at the Hero Section on Fresh Load (Unless a Section Hash Was Requested) ---
  if ('scrollRestoration' in window.history) {
    window.history.scrollRestoration = 'manual';
  }
  const resetToHeroIfNoHash = () => {
    if (!window.location.hash) {
      window.scrollTo(0, 0);
    }
  };
  resetToHeroIfNoHash();
  window.addEventListener('pageshow', resetToHeroIfNoHash);

  // --- 0b. Sleek One-Page Initial Loader (Waits for Fonts & Hero Visual, Capped at 1.4s) ---
  const pageLoader = document.getElementById('page-loader');
  if (pageLoader) {
    const loaderStartedAt = Date.now();
    const MIN_DISPLAY_MS = 420;
    const MAX_DISPLAY_MS = 1400;
    let loaderDismissed = false;

    const dismissLoader = (immediate = false) => {
      if (loaderDismissed) return;
      loaderDismissed = true;
      const finish = () => {
        pageLoader.classList.add('is-loaded');
        pageLoader.setAttribute('aria-hidden', 'true');
      };
      if (immediate) {
        finish();
        return;
      }
      const elapsed = Date.now() - loaderStartedAt;
      const remaining = Math.max(0, MIN_DISPLAY_MS - elapsed);
      if (remaining > 0) {
        setTimeout(finish, remaining);
      } else {
        finish();
      }
    };

    const reducedMotionAtBoot =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reducedMotionAtBoot) {
      dismissLoader(true);
    } else {
      const hardCapTimer = setTimeout(() => dismissLoader(true), MAX_DISPLAY_MS);
      const fontsReady =
        document.fonts && typeof document.fonts.ready?.then === 'function'
          ? document.fonts.ready.catch(() => {})
          : Promise.resolve();
      const firstHeroImg = document.querySelector('.hero-fallback-img.is-active');
      const heroVisualReady = new Promise((resolve) => {
        if (!firstHeroImg || firstHeroImg.complete) {
          resolve();
          return;
        }
        firstHeroImg.addEventListener('load', () => resolve(), { once: true });
        firstHeroImg.addEventListener('error', () => resolve(), { once: true });
      });
      const windowLoaded = new Promise((resolve) => {
        if (document.readyState === 'complete') {
          resolve();
          return;
        }
        window.addEventListener('load', () => resolve(), { once: true });
      });

      Promise.all([fontsReady, heroVisualReady, windowLoaded]).then(() => {
        clearTimeout(hardCapTimer);
        dismissLoader(false);
      });

      window.addEventListener('pageshow', (event) => {
        if (event.persisted) {
          clearTimeout(hardCapTimer);
          dismissLoader(true);
        }
      });
    }
  }

  // --- 1. Slide-Out Mobile Drawer Navigation ---
  const mobileToggle = document.getElementById('mobile-nav-toggle');
  const drawerOverlay = document.getElementById('mobile-drawer-overlay');
  const drawerPanel = document.getElementById('mobile-drawer');
  const drawerCloseBtn = document.getElementById('mobile-drawer-close');
  const drawerBrandLink = document.getElementById('drawer-brand-link');
  const drawerNavLinks = document.querySelectorAll('.drawer-nav-link, .drawer-cta-btn');

  const setDrawerState = (open) => {
    if (!drawerOverlay || !mobileToggle) return;
    drawerOverlay.classList.toggle('is-open', open);
    drawerOverlay.classList.toggle('open', open);
    drawerOverlay.setAttribute('aria-hidden', open ? 'false' : 'true');
    mobileToggle.classList.toggle('is-open', open);
    mobileToggle.classList.toggle('open', open);
    mobileToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.body.classList.toggle('modal-open', open);
  };

  if (mobileToggle && drawerOverlay) {
    mobileToggle.addEventListener('click', (event) => {
      event.stopPropagation();
      const isCurrentlyOpen =
        drawerOverlay.classList.contains('is-open') ||
        drawerOverlay.classList.contains('open');
      setDrawerState(!isCurrentlyOpen);
    });

    if (drawerCloseBtn) {
      drawerCloseBtn.addEventListener('click', () => setDrawerState(false));
    }

    if (drawerBrandLink) {
      drawerBrandLink.addEventListener('click', () => setDrawerState(false));
    }

    drawerOverlay.addEventListener('click', (event) => {
      if (drawerPanel && !drawerPanel.contains(event.target)) {
        setDrawerState(false);
      }
    });

    drawerNavLinks.forEach((link) => {
      link.addEventListener('click', () => {
        setDrawerState(false);
      });
    });

    document.addEventListener('keydown', (event) => {
      if (
        event.key === 'Escape' &&
        (drawerOverlay.classList.contains('is-open') || drawerOverlay.classList.contains('open'))
      ) {
        setDrawerState(false);
        mobileToggle.focus();
      }
    });
  }

  // --- 2. Header Scroll Elevation & Active Section Scroll-Spy ---
  const header = document.querySelector('.site-header');
  const desktopNavLinks = document.querySelectorAll('.nav-links .nav-link');
  const trackedSectionIds = ['calculator', 'services', 'commercial', 'checklist', 'why-us', 'contact'];
  const trackedSections = trackedSectionIds
    .map((id) => document.getElementById(id))
    .filter(Boolean);

  const updateScrollState = () => {
    if (window.scrollY > 20) {
      header?.classList.add('scrolled');
    } else {
      header?.classList.remove('scrolled');
    }

    if (trackedSections.length > 0 && desktopNavLinks.length > 0) {
      const scrollPosition = window.scrollY + 180;
      let currentSectionId = '';

      trackedSections.forEach((section) => {
        if (section.offsetTop <= scrollPosition) {
          currentSectionId = section.id;
        }
      });

      desktopNavLinks.forEach((link) => {
        const href = link.getAttribute('href');
        const matches = Boolean(currentSectionId && href === '#' + currentSectionId);
        link.classList.toggle('is-active', matches);
      });
    }
  };

  window.addEventListener('scroll', updateScrollState, { passive: true });
  updateScrollState();

  // --- 3. Section 02 Capabilities: 4-Section Selector & Geometric/Single View Controller ---
  const serviceTabs = document.querySelectorAll('.tab-btn');
  const serviceCards = document.querySelectorAll('.service-feature-card');
  const capabilitiesStage = document.getElementById('capabilities-stage');
  const inlineFilterTriggers = document.querySelectorAll('[data-select-filter]');

  const setCapabilityFilter = (filter) => {
    const normalizedFilter = filter || 'all';
    const isAllView = normalizedFilter === 'all';

    serviceTabs.forEach((tab) => {
      const matches = tab.getAttribute('data-filter') === normalizedFilter;
      tab.classList.toggle('active', matches);
      tab.setAttribute('aria-selected', matches ? 'true' : 'false');
    });

    if (capabilitiesStage) {
      capabilitiesStage.setAttribute('data-active-view', isAllView ? 'all' : 'single');
      capabilitiesStage.classList.toggle('is-all-view', isAllView);
      capabilitiesStage.classList.toggle('is-single-view', !isAllView);
    }

    serviceCards.forEach((card) => {
      const category = card.getAttribute('data-category');
      const shouldShow = isAllView || category === normalizedFilter;

      if (shouldShow) {
        card.classList.remove('is-hidden-panel');
        card.classList.toggle('is-expanded-panel', !isAllView);
        card.classList.remove('card-filtering-in');
        void card.offsetWidth;
        card.classList.add('card-filtering-in');
      } else {
        card.classList.remove('card-filtering-in', 'is-expanded-panel');
        card.classList.add('is-hidden-panel');
      }
    });
  };

  serviceTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const filter = tab.getAttribute('data-filter');
      setCapabilityFilter(filter);
    });
  });

  inlineFilterTriggers.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetFilter = btn.getAttribute('data-select-filter');
      setCapabilityFilter(targetFilter);
    });
  });

  // --- 4. Scroll-to-Top Button ---
  const scrollTopBtn = document.getElementById('btn-scroll-top');
  if (scrollTopBtn) {
    window.addEventListener('scroll', () => {
      if (window.scrollY > 400) {
        scrollTopBtn.classList.add('visible');
      } else {
        scrollTopBtn.classList.remove('visible');
      }
    }, { passive: true });

    scrollTopBtn.addEventListener('click', () => {
      window.scrollTo({
        top: 0,
        behavior: 'smooth'
      });
    });
  }

  // --- 5. Full-Bleed Slow-Motion Hero Video Reel, Fallbacks & Service Preview Card ---
  const heroLauncherBtns = document.querySelectorAll('.hero-service-btn');
  const heroFallbackImgs = document.querySelectorAll('.hero-fallback-img');
  const heroVideos = document.querySelectorAll('.hero-bg-video');
  const heroPreviewCard = document.getElementById('hero-service-preview');
  const heroPreviewTag = document.getElementById('hero-preview-tag');
  const heroPreviewTitle = document.getElementById('hero-preview-title');
  const heroPreviewDesc = document.getElementById('hero-preview-desc');
  const heroPreviewBullet1 = document.getElementById('hero-preview-bullet-1');
  const heroPreviewBullet2 = document.getElementById('hero-preview-bullet-2');
  const heroPreviewBullet3 = document.getElementById('hero-preview-bullet-3');
  const heroPreviewCta = document.getElementById('hero-preview-cta');
  const heroPreviewCtaText = document.getElementById('hero-preview-cta-text');
  const heroPrimaryCta = document.querySelector('.hero-primary-cta');

  const HERO_SERVICE_DETAILS = {
    residential: {
      tag: 'Residential cleaning',
      title: 'Whole-Home Residential Care',
      desc: "Standard recurring maintenance or intensive deep cleaning tailored to your home's layout.",
      bullets: [
        'Kitchens, baths, bedrooms, living rooms & floors',
        'Weekly, bi-weekly, monthly, or one-time visits',
        'Flat-rate online estimate — 50% deposit in person'
      ],
      ctaText: 'Start Residential Estimate'
    },
    moveinout: {
      tag: 'Move-In / Move-Out',
      title: 'Inspection-Ready Move Turnovers',
      desc: 'Thorough empty-home detailing for houses, apartments, condos, and townhomes.',
      bullets: [
        'Inside empty cabinets, closets, drawers & baseboards',
        'Kitchen appliances, baths & floor restoration',
        'Flat-rate quote based on home size — no online payment'
      ],
      ctaText: 'Start Move-In / Out Estimate'
    },
    airbnb: {
      tag: 'Airbnb & STR turnover',
      title: 'Guest-Ready Short-Term Turnovers',
      desc: 'Dependable resets between guests so your listing stays five-star clean.',
      bullets: [
        'Fresh linen resets, kitchen & bath sanitizing',
        'Per-turnover or recurring host scheduling',
        'Restock & readiness check before check-in'
      ],
      ctaText: 'Start Airbnb Estimate'
    },
    commercial: {
      tag: 'Commercial & offices',
      title: 'Commercial & Office Janitorial',
      desc: 'Reliable daytime or after-hours care for offices, medical suites, lobbies, and retail.',
      bullets: [
        'Workstations, conference rooms, entry glass & restrooms',
        'Custom Mon–Fri schedule including overnight options',
        'Custom quote settled at your on-site walkthrough'
      ],
      ctaText: 'Request Commercial Walkthrough'
    }
  };

  let activePreviewService = 'residential';
  let previewSwapTimer = null;

  const updateHeroServicePreview = (serviceKey) => {
    const info = HERO_SERVICE_DETAILS[serviceKey];
    if (!info || !heroPreviewCard) return;
    if (serviceKey === activePreviewService && heroPreviewTitle?.textContent === info.title) return;
    activePreviewService = serviceKey;

    const applyCopy = () => {
      if (heroPreviewTag) heroPreviewTag.textContent = info.tag;
      if (heroPreviewTitle) heroPreviewTitle.textContent = info.title;
      if (heroPreviewDesc) heroPreviewDesc.textContent = info.desc;
      if (heroPreviewBullet1) heroPreviewBullet1.textContent = info.bullets[0];
      if (heroPreviewBullet2) heroPreviewBullet2.textContent = info.bullets[1];
      if (heroPreviewBullet3) heroPreviewBullet3.textContent = info.bullets[2];
      if (heroPreviewCta) heroPreviewCta.setAttribute('data-preview-service', serviceKey);
      if (heroPreviewCtaText) heroPreviewCtaText.textContent = info.ctaText;
    };

    heroPreviewCard.classList.add('is-switching');
    if (previewSwapTimer) clearTimeout(previewSwapTimer);
    previewSwapTimer = setTimeout(() => {
      applyCopy();
      heroPreviewCard.classList.remove('is-switching');
    }, 110);
  };

  if (heroPreviewCta) {
    heroPreviewCta.addEventListener('click', (event) => {
      const serviceKey = heroPreviewCta.getAttribute('data-preview-service') || activePreviewService;
      if (serviceKey && typeof window.selectCalculatorService === 'function') {
        event.preventDefault();
        window.selectCalculatorService(serviceKey);
      }
    });
  }

  if (heroPrimaryCta) {
    heroPrimaryCta.addEventListener('click', (event) => {
      if (activePreviewService && typeof window.selectCalculatorService === 'function') {
        event.preventDefault();
        window.selectCalculatorService(activePreviewService);
      }
    });
  }

  // Keep hero service selection completely isolated from the background video reel
  const setActiveLauncherBtn = (activeBtn) => {
    heroLauncherBtns.forEach((btn) => {
      const isCurrent = btn === activeBtn;
      btn.classList.toggle('is-active', isCurrent);
      btn.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
    });
    const serviceKey = activeBtn.getAttribute('data-hero-service');
    if (serviceKey) {
      updateHeroServicePreview(serviceKey);
    }
  };

  heroLauncherBtns.forEach((btn) => {
    btn.addEventListener('mouseenter', () => setActiveLauncherBtn(btn));
    btn.addEventListener('focus', () => setActiveLauncherBtn(btn));
    btn.addEventListener('click', () => setActiveLauncherBtn(btn));
  });

  if (heroVideos.length > 0 || heroFallbackImgs.length > 0) {
    const reducedMotionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    const netConnection = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;

    const isSlowOrConstrainedNetwork = () => {
      if (!netConnection) return false;
      if (netConnection.saveData) return true;
      const eff = String(netConnection.effectiveType || '').toLowerCase();
      if (eff === 'slow-2g' || eff === '2g') return true;
      if (typeof netConnection.downlink === 'number' && netConnection.downlink > 0 && netConnection.downlink < 0.7) {
        return true;
      }
      return false;
    };

    const isReducedMotionEnabled = () => Boolean(reducedMotionQuery && reducedMotionQuery.matches);
    const shouldAvoidVideoMotion = () => isReducedMotionEnabled() || isSlowOrConstrainedNetwork();

    const clipCount = Math.max(heroVideos.length, heroFallbackImgs.length);
    let activeClip = 0;
    let reelTimer = null;
    let prewarmTimer = null;
    const pauseTimeouts = new Map();
    const stallTimeouts = new Map();

    const clearStallWatchdog = (video) => {
      const existing = stallTimeouts.get(video);
      if (existing) {
        clearTimeout(existing);
        stallTimeouts.delete(video);
      }
    };

    const scheduleStallWatchdog = (video) => {
      if (!video) return;
      clearStallWatchdog(video);
      // If a poor network stalls playback for >4s, smoothly fall back to the crisp photo layer underneath
      const id = setTimeout(() => {
        if (video.paused || video.readyState < 2 || video.error) {
          video.classList.remove('is-ready');
        }
        stallTimeouts.delete(video);
      }, 4000);
      stallTimeouts.set(video, id);
    };

    const ensureVideoLoaded = (video) => {
      if (!video || video.dataset.failed === 'true' || shouldAvoidVideoMotion()) return;
      const lazySrc = video.getAttribute('data-src');
      if (!video.getAttribute('src') && lazySrc) {
        video.setAttribute('src', lazySrc);
        video.load();
      }
    };

    const markVideoReady = (video) => {
      if (!video || video.dataset.failed === 'true' || video.error || shouldAvoidVideoMotion()) return;
      if (video.readyState >= 2) {
        clearStallWatchdog(video);
        video.classList.add('is-ready');
      }
    };

    const pauseAllVideosToFallback = () => {
      heroVideos.forEach((v) => {
        clearStallWatchdog(v);
        try {
          v.pause();
        } catch {
          // Ignore pause error
        }
        v.classList.remove('is-ready');
      });
    };

    const playVideoSafely = (video) => {
      if (!video || shouldAvoidVideoMotion() || video.dataset.failed === 'true') return;
      ensureVideoLoaded(video);
      video.muted = true;
      video.playsInline = true;
      markVideoReady(video);
      if (video.readyState < 2) {
        scheduleStallWatchdog(video);
      }
      try {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.then === 'function') {
          playPromise
            .then(() => {
              markVideoReady(video);
            })
            .catch(() => {
              clearStallWatchdog(video);
              video.classList.remove('is-ready');
            });
        }
      } catch {
        clearStallWatchdog(video);
        video.classList.remove('is-ready');
      }
    };

    heroVideos.forEach((video) => {
      if (video.error) {
        video.dataset.failed = 'true';
        video.classList.remove('is-ready');
      }
      video.addEventListener('loadeddata', () => markVideoReady(video));
      video.addEventListener('canplay', () => markVideoReady(video));
      video.addEventListener('playing', () => markVideoReady(video));
      video.addEventListener('timeupdate', () => {
        if (video.currentTime > 0.05) {
          markVideoReady(video);
        }
      });
      video.addEventListener('waiting', () => {
        if (video.classList.contains('is-active')) {
          scheduleStallWatchdog(video);
        }
      });
      video.addEventListener('stalled', () => {
        if (video.classList.contains('is-active')) {
          scheduleStallWatchdog(video);
        }
      });
      const handleVideoFailure = () => {
        clearStallWatchdog(video);
        video.dataset.failed = 'true';
        video.classList.remove('is-ready');
      };
      video.addEventListener('error', handleVideoFailure);
      video.addEventListener('abort', () => {
        if (video.error) handleVideoFailure();
      });
    });

    const setActiveClip = (index) => {
      if (clipCount === 0) return;
      const nextIndex = ((Number(index) || 0) % clipCount + clipCount) % clipCount;
      activeClip = nextIndex;

      heroFallbackImgs.forEach((img) => {
        const idx = Number(img.getAttribute('data-hero-fallback-index'));
        img.classList.toggle('is-active', idx === activeClip);
      });

      heroVideos.forEach((video) => {
        const idx = Number(video.getAttribute('data-video-index'));
        const existingPause = pauseTimeouts.get(video);
        if (existingPause) {
          clearTimeout(existingPause);
          pauseTimeouts.delete(video);
        }

        if (idx === activeClip) {
          video.classList.add('is-active');
          if (!shouldAvoidVideoMotion() && video.dataset.failed !== 'true') {
            if (video.ended || video.currentTime > 7.5) {
              try {
                video.currentTime = 0;
              } catch {
                // Ignore seek error before metadata loads
              }
            }
            playVideoSafely(video);
          } else {
            clearStallWatchdog(video);
            try {
              video.pause();
            } catch {
              // Ignore pause error
            }
            video.classList.remove('is-ready');
          }
        } else {
          video.classList.remove('is-active');
          clearStallWatchdog(video);
          const pauseId = setTimeout(() => {
            try {
              video.pause();
            } catch {
              // Ignore pause error
            }
            pauseTimeouts.delete(video);
          }, 700);
          pauseTimeouts.set(video, pauseId);
        }
      });

      // Quietly pre-warm the upcoming clip shortly before the next crossfade on healthy networks
      if (prewarmTimer) {
        clearTimeout(prewarmTimer);
        prewarmTimer = null;
      }
      if (!shouldAvoidVideoMotion() && clipCount > 1) {
        const upcomingIdx = (activeClip + 1) % clipCount;
        prewarmTimer = setTimeout(() => {
          const upcomingVideo = heroVideos[upcomingIdx];
          if (upcomingVideo && upcomingVideo.dataset.failed !== 'true') {
            ensureVideoLoaded(upcomingVideo);
          }
        }, 6200);
      }
    };

    const stopReelTimer = () => {
      if (reelTimer) {
        clearInterval(reelTimer);
        reelTimer = null;
      }
      if (prewarmTimer) {
        clearTimeout(prewarmTimer);
        prewarmTimer = null;
      }
    };

    const startReelTimer = () => {
      stopReelTimer();
      // Keep steady static hero photo when prefers-reduced-motion is enabled;
      // on slow/Save-Data networks, gently crossfade the crisp fallback photography instead of streaming video
      if (isReducedMotionEnabled() || clipCount < 2) return;
      reelTimer = setInterval(() => {
        if (!document.hidden) {
          setActiveClip(activeClip + 1);
        }
      }, 8500);
    };

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopReelTimer();
        heroVideos.forEach((v) => {
          clearStallWatchdog(v);
          try {
            v.pause();
          } catch {
            // Ignore pause error
          }
        });
      } else {
        setActiveClip(activeClip);
        startReelTimer();
      }
    });

    const handleEnvironmentChange = () => {
      if (shouldAvoidVideoMotion()) {
        pauseAllVideosToFallback();
        if (isReducedMotionEnabled()) {
          stopReelTimer();
        } else {
          startReelTimer();
        }
      } else {
        setActiveClip(activeClip);
        startReelTimer();
      }
    };

    if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
      reducedMotionQuery.addEventListener('change', handleEnvironmentChange);
    }

    if (netConnection && typeof netConnection.addEventListener === 'function') {
      netConnection.addEventListener('change', handleEnvironmentChange);
    }

    setActiveClip(0);
    startReelTimer();
  }

  // --- 6. Scroll-Reveal Viewport Observer ---
  const revealElements = document.querySelectorAll('.reveal-on-scroll');
  if (revealElements.length > 0) {
    document.documentElement.classList.add('js-ready');

    if ('IntersectionObserver' in window) {
      const revealObserver = new IntersectionObserver(
        (entries, observer) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              entry.target.classList.add('is-visible');
              observer.unobserve(entry.target);
            }
          });
        },
        {
          root: null,
          rootMargin: '0px 0px -8% 0px',
          threshold: 0.12
        }
      );

      revealElements.forEach((el) => revealObserver.observe(el));
    } else {
      revealElements.forEach((el) => el.classList.add('is-visible'));
    }
  }

  // --- 7. Live Calculator Price Feedback Pulse ---
  const calcContainer = document.querySelector('.calc-inputs-wrapper');
  const priceDisplay = document.querySelector('.quote-price-amount');
  if (calcContainer && priceDisplay) {
    let pulseTimeout = null;
    const triggerPricePulse = () => {
      priceDisplay.classList.add('price-pulse');
      if (pulseTimeout) clearTimeout(pulseTimeout);
      pulseTimeout = setTimeout(() => {
        priceDisplay.classList.remove('price-pulse');
      }, 220);
    };

    calcContainer.addEventListener('click', (event) => {
      const interactive = event.target.closest('button, label.service-card-option, label.freq-card-option');
      if (interactive) triggerPricePulse();
    });

    calcContainer.addEventListener('input', () => {
      triggerPricePulse();
    });
  }
})();


