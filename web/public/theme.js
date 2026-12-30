// Runs before the page is painted. The rest is in src/theme.tsx.
document.documentElement.dataset.theme = localStorage.getItem('theme') ?? 'system';
