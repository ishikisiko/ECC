(() => {
  'use strict';

  const root = document.documentElement;
  const storageKey = 'ecc-theme';
  const validTheme = value => value === 'light' ? 'light' : 'dark';

  function rememberedTheme() {
    try {
      return validTheme(localStorage.getItem(storageKey));
    } catch {
      return validTheme(root.dataset.theme);
    }
  }

  function updateButtons(theme) {
    const light = theme === 'light';
    for (const button of document.querySelectorAll('[data-ecc-theme-toggle]')) {
      const label = light ? '切换为深色主题' : '切换为浅色主题';
      button.textContent = light ? '深色' : '浅色';
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-pressed', String(light));
      button.title = label;
    }
  }

  function applyTheme(value, persist = false, notify = false) {
    const theme = validTheme(value);
    const changed = root.dataset.theme !== theme;
    if (changed) root.dataset.theme = theme;
    if (persist) {
      try { localStorage.setItem(storageKey, theme); } catch {}
    }
    updateButtons(theme);
    if (changed || notify) window.dispatchEvent(new CustomEvent('ecc-theme-change', { detail: { theme } }));
  }

  applyTheme(rememberedTheme());

  function initialize() {
    const navigation = document.querySelector('.ecc-workbench-nav[data-ecc-page]');
    if (!navigation) return;
    root.dataset.eccPage = navigation.dataset.eccPage;
    applyTheme(rememberedTheme(), false, true);
    const currentLink = navigation.querySelector('[aria-current="page"]');
    const tabs = currentLink?.parentElement;
    if (tabs && tabs.scrollWidth > tabs.clientWidth) {
      currentLink.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    document.addEventListener('click', event => {
      if (!event.target.closest('[data-ecc-theme-toggle]')) return;
      applyTheme(root.dataset.theme === 'light' ? 'dark' : 'light', true);
    });

    window.addEventListener('storage', event => {
      if (event.key === storageKey || event.key === null) applyTheme(rememberedTheme());
    });
    window.addEventListener('pageshow', () => applyTheme(rememberedTheme(), false, true));
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
  else initialize();
})();
