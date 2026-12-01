// Renders the React-based dashboard at /dashboard.
// The JS and CSS bundles are content-hashed static files (see
// scripts/build-dashboard.ts): Workers Static Assets serves them on
// Cloudflare and apps/platform-bun/src/server.ts from disk, so only their
// paths ride in the worker bundle.
import manifest from "./dist/manifest.json"
import { renderI18nScript } from "../i18n"

export function DashboardPage(): string {
  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Dashboard — Copilot Gateway</title>
<link rel="icon" type="image/png" href="/favicon.png" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
${renderI18nScript()}
<script>
  (function() {
    var saved = localStorage.getItem('theme');
    var sys = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    var theme = saved || sys;
    document.documentElement.setAttribute('data-theme', theme);
    window.__currentTheme = theme;
  })();
  function toggleTheme() {
    var current = document.documentElement.getAttribute('data-theme');
    var next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('theme', next);
    window.__currentTheme = next;
    window.dispatchEvent(new CustomEvent('theme-changed', { detail: next }));
  }
</script>
<link rel="stylesheet" href="${manifest.css}" />
</head>
<body class="min-h-screen">
<div id="app"></div>
<script type="module" src="${manifest.js}"></script>
</body>
</html>`
}
