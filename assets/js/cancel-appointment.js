/**
 * SMARTS PRO SOLUTIONS — CUSTOMER APPOINTMENT CANCELLATION CONTROLLER
 * Progressive-enhances /api/cancel-appointment so email link scanners on GET never trigger mutations,
 * requires a clear two-tap confirmation, and delegates POST calls exclusively through api.js.
 * Zero inline scripts, zero raw HTML sinks, and strips ?token= from the address bar on load.
 */
(function () {
  'use strict';

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function renderStatus(banner, type, headingText, detailText, extraNote) {
    if (!banner) return;
    banner.classList.remove('is-hidden', 'status-success', 'status-warning', 'status-error');
    banner.classList.add(
      type === 'success'
        ? 'status-success'
        : type === 'warning'
          ? 'status-warning'
          : 'status-error'
    );
    banner.replaceChildren();

    const heading = createEl('strong', 'intake-status-heading', headingText);
    const copy = createEl('p', 'intake-status-copy', detailText);
    banner.append(heading, copy);

    if (extraNote) {
      const note = createEl('p', 'intake-status-copy finish-early-open-list', extraNote);
      banner.append(note);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    const card = document.getElementById('cancel-appointment-card');
    if (!card) return;

    const token = card.getAttribute('data-cancel-token') || '';
    const targetDate = card.getAttribute('data-target-date') || '';
    const isRecurring = card.getAttribute('data-is-recurring') === 'true';

    // Scrub signed token query parameter from browser address bar & session history
    if (
      token &&
      window.location &&
      window.location.search &&
      window.history &&
      typeof window.history.replaceState === 'function'
    ) {
      try {
        window.history.replaceState(null, '', window.location.pathname);
      } catch {
        // Non-fatal if browser restricts replaceState
      }
    }

    const btnCancel = document.getElementById('btn-customer-cancel');
    const btnKeep = document.getElementById('btn-customer-cancel-keep');
    const actionsWrap = document.getElementById('cancel-appointment-actions');
    const statusBanner = document.getElementById('cancel-appointment-status');

    if (!token || !btnCancel || !statusBanner) return;

    const idleLabel = isRecurring ? 'Skip This Single Visit' : 'Cancel Appointment';
    const armedLabel = isRecurring
      ? 'Tap Again to Confirm Skipping This Visit'
      : 'Tap Again to Permanently Cancel Appointment';

    let inFlight = false;
    let armed = false;
    let armTimer = null;

    function resetArm() {
      armed = false;
      if (armTimer) {
        clearTimeout(armTimer);
        armTimer = null;
      }
      btnCancel.classList.remove('is-armed');
      btnCancel.textContent = idleLabel;
      if (btnKeep) {
        btnKeep.classList.add('is-hidden');
      }
    }

    if (btnKeep) {
      btnKeep.addEventListener('click', () => {
        if (inFlight) return;
        resetArm();
      });
    }

    btnCancel.addEventListener('click', async () => {
      if (inFlight) return;

      if (!armed) {
        armed = true;
        btnCancel.classList.add('is-armed');
        btnCancel.textContent = armedLabel;
        if (btnKeep) {
          btnKeep.classList.remove('is-hidden');
        }
        armTimer = setTimeout(resetArm, 8000);
        return;
      }

      if (
        !window.SmartsProBackend ||
        typeof window.SmartsProBackend.confirmCustomerCancel !== 'function'
      ) {
        renderStatus(
          statusBanner,
          'error',
          'Cancellation Service Unavailable',
          'Please refresh this page or call (318) 564-4360 for immediate assistance.'
        );
        resetArm();
        return;
      }

      inFlight = true;
      btnCancel.disabled = true;
      if (btnKeep) btnKeep.disabled = true;

      renderStatus(
        statusBanner,
        'warning',
        isRecurring ? 'Skipping Single Visit...' : 'Canceling Appointment...',
        isRecurring
          ? 'Updating your single visit on our schedule while keeping all future recurring dates booked...'
          : 'Removing your appointment from our schedule and sending confirmation emails...'
      );

      try {
        const result = await window.SmartsProBackend.confirmCustomerCancel(token, targetDate);
        if (result && result.success) {
          renderStatus(
            statusBanner,
            'success',
            result.isRecurring ? 'Single Visit Skipped' : 'Appointment Canceled',
            result.message || 'Your schedule change has been confirmed and emailed to you.',
            result.isRecurring
              ? 'All other future recurring visits remain scheduled as planned. Call (318) 564-4360 to cancel multiple dates or end your recurring plan.'
              : 'Need to book a different day? Visit smartsprosolutions.com or call (318) 564-4360.'
          );
          if (actionsWrap) {
            actionsWrap.classList.add('is-hidden');
          }
        } else {
          renderStatus(
            statusBanner,
            'error',
            result && result.code === 'CANCEL_WINDOW_CLOSED_24H'
              ? 'Within 24 Hours — Online Cancellation Locked'
              : 'Unable to Complete Cancellation',
            (result && result.message) ||
              'Please try again or call Smarts Pro Solutions directly at (318) 564-4360.'
          );
          btnCancel.disabled = false;
          if (btnKeep) btnKeep.disabled = false;
        }
      } finally {
        inFlight = false;
        resetArm();
      }
    });
  });
})();
