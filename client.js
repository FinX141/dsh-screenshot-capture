/**
 * Screenshot to composer — browser half.
 *
 * One camera control beside the composer's send area. Activating it asks the
 * Host to run the region picker; the reply is an image/png body that becomes a
 * draft attachment through the composer's own paste intake, so the screenshot
 * is uploaded and shown exactly like a pasted image.
 */
window.__ModuleLoader__.load({
  id: 'dsh-screenshot-capture',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useReducer, useState } = React;

    const NS = 'screenshotCapture';
    const STYLE_ID = 'dsh-screenshot-capture-style';
    /** Same path the Host registers on the authenticated fetch handler. */
    const ROUTE = 'api/screenshot-capture/region';

    const DICTS = {
      en: {
        capture: 'Screenshot a region',
        busy: 'Taking a screenshot…',
        failed: 'The screenshot failed',
        failedDetail: 'The screenshot failed: {reason}',
        inProgress: 'A screenshot is already being taken',
        unavailable: 'The composer cannot take an attachment right now',
      },
      zh: {
        capture: '截图',
        busy: '正在截图…',
        failed: '截图失败',
        failedDetail: '截图失败：{reason}',
        inProgress: '已经在截一张图了',
        unavailable: '聊天框现在不能添加附件',
      },
    };

    const CSS = `
      .scc-button {
        display: grid;
        place-items: center;
        flex: none;
        width: 28px;
        height: 28px;
        padding: 0;
        border: none;
        border-radius: 999px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
        transition: background-color 120ms ease, color 120ms ease;
      }
      .scc-button:hover:not(:disabled) {
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-primary);
      }
      .scc-button:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 1px;
      }
      .scc-button:disabled {
        opacity: 0.5;
        cursor: default;
      }
      .scc-button[data-busy='true'] .scc-glyph {
        animation: scc-pulse 1000ms ease-in-out infinite;
      }
      @keyframes scc-pulse {
        0%, 100% { opacity: 0.35; }
        50% { opacity: 1; }
      }
      @media (prefers-reduced-motion: reduce) {
        .scc-button[data-busy='true'] .scc-glyph { animation: none; opacity: 0.6; }
      }
      .scc-notice {
        position: fixed;
        left: 50%;
        bottom: 160px;
        transform: translateX(-50%);
        z-index: 40;
        display: flex;
        align-items: center;
        gap: 8px;
        box-sizing: border-box;
        max-width: min(520px, calc(100vw - 48px));
        padding: 9px 14px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 12px;
        background: var(--dsw-alias-bg-overlay);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
        font-size: 13px;
        line-height: 20px;
      }
      /* Doubled selector: the frame overlay sets pointer-events on every child. */
      .scc-notice.scc-notice {
        pointer-events: none;
      }
      .scc-notice svg {
        flex: none;
        color: var(--dsw-alias-state-error-primary);
      }
    `;

    /** One camera glyph used by the composer control. */
    function CameraGlyph(props) {
      const size = props && props.size ? props.size : 16;
      return h(
        'svg',
        {
          className: 'scc-glyph',
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M3.1 4.7h1.8l1-1.8h4.2l1 1.8h1.8c.66 0 1.2.54 1.2 1.2v5.5c0 .66-.54 1.2-1.2 1.2H3.1c-.66 0-1.2-.54-1.2-1.2V5.9c0-.66.54-1.2 1.2-1.2Z',
          stroke: 'currentColor',
          strokeWidth: 1.15,
          strokeLinejoin: 'round',
        }),
        h('circle', {
          cx: 8,
          cy: 9,
          r: 2.1,
          stroke: 'currentColor',
          strokeWidth: 1.15,
        }),
      );
    }

    /** Minimal observable value store for entries rendered in two slots. */
    function createStore(initial) {
      let value = initial;
      const listeners = new Set();
      return {
        get() {
          return value;
        },
        set(next) {
          value = next;
          for (const listener of [...listeners]) listener();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    }

    /** Re-render on a language change; the translate function is rebound each render. */
    function useLanguageRevision(ctx) {
      const [, bump] = useReducer((count) => count + 1, 0);
      useEffect(() => ctx.locale.subscribe(() => bump()), [ctx]);
    }

    /** `screenshot-20261117-005145.png` for the draft card and the model request. */
    function screenshotName() {
      const now = new Date();
      const pad = (value) => String(value).padStart(2, '0');
      return (
        'screenshot-' +
        now.getFullYear() +
        pad(now.getMonth() + 1) +
        pad(now.getDate()) +
        '-' +
        pad(now.getHours()) +
        pad(now.getMinutes()) +
        pad(now.getSeconds()) +
        '.png'
      );
    }

    /** Keep a host reason inside one short notice line. */
    function shorten(value, limit) {
      const text = String(value ?? '').replace(/\s+/g, ' ').trim();
      return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
    }

    /**
     * Ask the Host for one region and turn the reply into a file.
     * @param ctx - plugin context, read for the active locale.
     * @returns the PNG file, or null when the user cancelled the pick.
     */
    async function requestScreenshot(ctx) {
      const url = new URL(ROUTE, document.baseURI);
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'x-dsh-locale': String(ctx.locale.getLocale().active ?? '') },
      });
      if (response.status === 204) return null;
      if (!response.ok) {
        let reason = '';
        try {
          const body = await response.json();
          if (body && typeof body.message === 'string') reason = body.message;
        } catch {
          // A non-JSON rejection keeps the status as its reason.
        }
        const failure = new Error(reason || 'HTTP ' + response.status);
        failure.status = response.status;
        throw failure;
      }
      const blob = await response.blob();
      if (blob.size === 0) throw new Error('empty image');
      return new File([blob], screenshotName(), { type: 'image/png' });
    }

    /**
     * Hand the file to the composer through its document-level paste intake.
     * @param file - the captured screenshot.
     * @param card - the composer card this control lives in, when known.
     * @returns whether a composer accepted the file.
     */
    function deliverToComposer(file, card) {
      const transfer = new DataTransfer();
      transfer.items.add(file);
      let event = null;
      try {
        event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
      } catch {
        event = null;
      }
      if (event === null || event.clipboardData !== transfer) {
        event = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: transfer });
      }
      // The shared paste route addresses the composer that last took focus; this
      // control keeps the editor focused, so point the route at its own card.
      if (card !== null && card !== undefined) {
        try {
          card.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        } catch {
          // Without the hint the route still falls back to the focused or main composer.
        }
      }
      document.dispatchEvent(event);
      return event.defaultPrevented;
    }

    /** The composer toolbar control. */
    function createButton(ctx, notice) {
      return function ScreenshotButton() {
        useLanguageRevision(ctx);
        const t = ctx.locale.bind(NS);
        const [busy, setBusy] = useState(false);
        const buttonRef = React.useRef(null);
        const tRef = React.useRef(t);
        tRef.current = t;

        const takeScreenshot = useCallback(async () => {
          if (busy) return;
          setBusy(true);
          try {
            const file = await requestScreenshot(ctx);
            if (file === null) return;
            const card = buttonRef.current === null ? null : buttonRef.current.closest('[data-composer-card]');
            // One immediate attempt, then one after a short wait: the composer
            // refuses attachments while it is submitting its own message.
            if (!deliverToComposer(file, card)) {
              await new Promise((resolve) => window.setTimeout(resolve, 1200));
              if (!deliverToComposer(file, card)) notice.show(tRef.current('unavailable'));
            }
          } catch (error) {
            if (window.console && window.console.warn) window.console.warn('[screenshot-capture]', error);
            const status = error && typeof error.status === 'number' ? error.status : 0;
            if (status === 409) {
              notice.show(tRef.current('inProgress'));
            } else {
              const reason = shorten(error instanceof Error ? error.message : String(error), 120);
              notice.show(reason.length > 0 ? tRef.current('failedDetail', { reason }) : tRef.current('failed'));
            }
          } finally {
            setBusy(false);
          }
        }, [busy, notice]);

        return h(
          'button',
          {
            type: 'button',
            ref: buttonRef,
            className: 'scc-button',
            title: busy ? t('busy') : t('capture'),
            'aria-label': busy ? t('busy') : t('capture'),
            'aria-busy': busy ? 'true' : undefined,
            'data-busy': busy ? 'true' : 'false',
            disabled: busy,
            onMouseDown: (event) => {
              // Keep the caret in the editor while the control is pressed.
              event.preventDefault();
            },
            onClick: () => {
              void takeScreenshot();
            },
          },
          h(CameraGlyph, { size: 16 }),
        );
      };
    }

    /** Transient failure notice in the frame-wide overlay layer. */
    function createNoticeView(ctx, notice) {
      return function ScreenshotNotice() {
        useLanguageRevision(ctx);
        const message = React.useSyncExternalStore(notice.subscribe, notice.get);
        useEffect(() => {
          if (message === null) return undefined;
          const timer = window.setTimeout(() => notice.hide(message.seq), 5000);
          return () => window.clearTimeout(timer);
        }, [message]);
        if (message === null) return null;
        return h(
          'div',
          { className: 'scc-notice', role: 'status', 'aria-live': 'polite' },
          h(
            'svg',
            { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
            h('circle', { cx: 8, cy: 8, r: 6.4, stroke: 'currentColor', strokeWidth: 1.3 }),
            h('path', { d: 'M8 4.9v3.6', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
            h('circle', { cx: 8, cy: 11.2, r: 0.85, fill: 'currentColor' }),
          ),
          h('span', null, message.text),
        );
      };
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const element = document.createElement('style');
          element.id = STYLE_ID;
          element.textContent = CSS;
          document.head.appendChild(element);
          return () => {
            element.remove();
          };
        }, 'screenshot-capture: styles');

        ctx.effect(() => {
          const disposers = [];
          for (const locale of Object.keys(DICTS)) {
            try {
              disposers.push(ctx.locale.register(NS, locale, DICTS[locale]));
            } catch {
              // Another dictionary may already own this locale; keep the rest.
            }
          }
          return () => {
            for (const dispose of disposers) dispose();
          };
        }, 'screenshot-capture: dictionaries');

        const notice = (() => {
          const store = createStore(null);
          let sequence = 0;
          return {
            subscribe: store.subscribe,
            get: store.get,
            show(text) {
              sequence += 1;
              store.set({ text, seq: sequence });
            },
            hide(seq) {
              const current = store.get();
              if (current !== null && current.seq === seq) store.set(null);
            },
          };
        })();

        const Button = createButton(ctx, notice);
        const Notice = createNoticeView(ctx, notice);

        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register({ name: 'conversation.input.right', id: 'screenshot-capture', order: 10 }, Button),
        );

        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'screenshot-capture.notice', order: 30 }, Notice),
        );
      },
    };
  },
});
