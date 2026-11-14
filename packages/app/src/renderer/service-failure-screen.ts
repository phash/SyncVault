// ---------------------------------------------------------------------------
// SyncVault — the fatal "service failed to start" screen
// ---------------------------------------------------------------------------
// Built with the DOM, not React: the React tree has been unmounted by the
// time it shows (bootstrap.tsx). The window is frameless, so with the tree
// gone there is no titlebar — the screen brings its own drag strip and the
// two controls that still make sense: start again, and close the window.
//
// It covers the viewport (`position: fixed`). Before, it was appended below
// the 100vh app shell and `body { overflow: hidden }` made it unreachable:
// the user saw a normal-looking app in which nothing worked
// (Review 2026-11-12 #26).
// ---------------------------------------------------------------------------

import type { ServiceFailureText } from './service-failure-text.js';

export interface ServiceFailureActions {
  restart: () => void;
  close: () => void;
}

function button(label: string, variant: 'primary' | 'secondary', onClick: () => void): HTMLElement {
  const el = document.createElement('button');
  el.type = 'button';
  // `.sv-btn` carries the visible focus ring (components.css).
  el.className = `sv-btn sv-btn--${variant}`;
  el.textContent = label;
  el.addEventListener('click', onClick);
  return el;
}

export function renderServiceFailure(
  message: string,
  text: ServiceFailureText,
  actions: ServiceFailureActions,
): HTMLElement {
  document.getElementById('splash')?.remove();

  const wrapper = document.createElement('div');
  wrapper.setAttribute('role', 'alert');
  wrapper.setAttribute('data-testid', 'service-failure');
  wrapper.style.cssText =
    'position: fixed; inset: 0; z-index: 10000; overflow: auto; display: flex;' +
    ' flex-direction: column; color: #fff; font-family: sans-serif; background: #151921;';

  // The titlebar class makes the strip the drag region of the window.
  const drag = document.createElement('div');
  drag.className = 'sv-titlebar';
  drag.setAttribute('aria-hidden', 'true');

  const body = document.createElement('div');
  body.style.cssText = 'padding: 2rem; max-width: 48rem;';

  const heading = document.createElement('h1');
  heading.style.cssText = 'margin: 0 0 1rem; font-size: 1.5rem;';
  heading.textContent = text.title;

  const msg = document.createElement('p');
  msg.style.overflowWrap = 'anywhere';
  msg.textContent = message;

  const hint = document.createElement('p');
  hint.style.marginTop = '1rem';
  hint.textContent = text.hint;

  const buttons = document.createElement('div');
  buttons.style.cssText = 'display: flex; gap: 0.75rem; margin-top: 1.5rem;';
  const restart = button(text.restart, 'primary', actions.restart);
  buttons.append(restart, button(text.close, 'secondary', actions.close));

  body.append(heading, msg, hint, buttons);
  wrapper.append(drag, body);
  document.body.appendChild(wrapper);
  restart.focus();
  return wrapper;
}
