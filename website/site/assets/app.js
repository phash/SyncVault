/* SyncVault site — tiny progressive-enhancement helpers (no dependencies). */
(function () {
  'use strict';

  // ── Mobile nav toggle ────────────────────────────────────────────────
  var toggle = document.querySelector('.nav-toggle');
  var links = document.querySelector('.nav-links');
  if (toggle && links) {
    toggle.addEventListener('click', function () {
      var open = links.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }

  // ── Scroll reveal ────────────────────────────────────────────────────
  var reveals = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window && reveals.length) {
    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (e) {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -8% 0px' }
    );
    reveals.forEach(function (el) {
      io.observe(el);
    });
  } else {
    reveals.forEach(function (el) {
      el.classList.add('in');
    });
  }

  // ── Copy-to-clipboard buttons (data-copy="<text>") ───────────────────
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var text = btn.getAttribute('data-copy');
      if (!text || !navigator.clipboard) return;
      var prev = btn.textContent;
      navigator.clipboard.writeText(text).then(function () {
        btn.textContent = 'Kopiert ✓';
        setTimeout(function () {
          btn.textContent = prev;
        }, 1600);
      }).catch(function () {
        btn.textContent = 'Kopieren fehlgeschlagen';
        setTimeout(function () {
          btn.textContent = prev;
        }, 1600);
      });
    });
  });

  // ── Current year in footers ──────────────────────────────────────────
  document.querySelectorAll('[data-year]').forEach(function (el) {
    el.textContent = new Date().getFullYear();
  });
})();
