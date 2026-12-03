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

  if (heroVideos.length > 0 || heroFallbackImgs.length > 0) {
    const reducedMotionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    const saveDataEnabled = Boolean(navigator.connection && navigator.connection.saveData);
    const shouldAvoidVideoMotion = () =>
      Boolean((reducedMotionQuery && reducedMotionQuery.matches) || saveDataEnabled);

    const clipCount = Math.max(heroVideos.length, heroFallbackImgs.length);
    let activeClip = 0;
    let reelTimer = null;
    const pauseTimeouts = new Map();

    const ensureVideoLoaded = (video) => {
      if (!video || video.dataset.failed === 'true') return;
      const lazySrc = video.getAttribute('data-src');
      if (!video.getAttribute('src') && lazySrc) {
        video.setAttribute('src', lazySrc);
        video.load();
      }
    };

    const markVideoReady = (video) => {
      if (!video || video.dataset.failed === 'true' || video.error) return;
      if (video.readyState >= 2) {
        video.classList.add('is-ready');
      }
    };

    const playVideoSafely = (video) => {
      if (!video || shouldAvoidVideoMotion() || video.dataset.failed === 'true') return;
      ensureVideoLoaded(video);
      video.muted = true;
      video.playsInline = true;
      markVideoReady(video);
      try {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.then === 'function') {
          playPromise
            .then(() => {
              markVideoReady(video);
            })
            .catch(() => {
              video.classList.remove('is-ready');
            });
        }
      } catch {
        video.classList.remove('is-ready');
      }
    };

    heroVideos.forEach((video) => {
      video.addEventListener('loadeddata', () => markVideoReady(video));
      video.addEventListener('canplay', () => markVideoReady(video));
      video.addEventListener('playing', () => markVideoReady(video));
      video.addEventListener('timeupdate', () => markVideoReady(video));
      video.addEventListener('error', () => {
        video.dataset.failed = 'true';
        video.classList.remove('is-ready');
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
          if (!shouldAvoidVideoMotion()) {
            if (video.ended || video.currentTime > 7.5) {
              try {
                video.currentTime = 0;
              } catch {
                // Ignore seek error before metadata loads
              }
            }
            playVideoSafely(video);
          } else {
            video.pause();
            video.classList.remove('is-ready');
          }
        } else {
          video.classList.remove('is-active');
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
    };

    const stopReelTimer = () => {
      if (reelTimer) {
        clearInterval(reelTimer);
        reelTimer = null;
      }
    };

    const startReelTimer = () => {
      stopReelTimer();
      if (shouldAvoidVideoMotion() || clipCount < 2) return;
      reelTimer = setInterval(() => {
        if (!document.hidden) {
          setActiveClip(activeClip + 1);
        }
      }, 8200);
    };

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
      const clipIndex = activeBtn.getAttribute('data-hero-clip');
      if (clipIndex !== null) {
        setActiveClip(Number(clipIndex));
        startReelTimer();
      }
    };

    heroLauncherBtns.forEach((btn) => {
      btn.addEventListener('mouseenter', () => setActiveLauncherBtn(btn));
      btn.addEventListener('focus', () => setActiveLauncherBtn(btn));
      btn.addEventListener('click', () => {
        setActiveLauncherBtn(btn);
      });
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopReelTimer();
        heroVideos.forEach((v) => {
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

    if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
      reducedMotionQuery.addEventListener('change', () => {
        if (shouldAvoidVideoMotion()) {
          stopReelTimer();
          heroVideos.forEach((v) => {
            try {
              v.pause();
            } catch {
              // Ignore pause error
            }
            v.classList.remove('is-ready');
          });
        } else {
          setActiveClip(activeClip);
          startReelTimer();
        }
      });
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


