# Tech Stack

| Area         | Technology                                                                  |
| ------------ | --------------------------------------------------------------------------- |
| Runtime      | Node.js >=24.14.0 (engines floor; dev host on Node 26)                      |
| Language     | TypeScript 6.x (strict)                                                     |
| Desktop      | Electron 42.11.18 (`electronVersion` in electron-builder.yml)               |
| UI           | React 19 + CSS custom properties                                            |
| HTTP Server  | Fastify 5 + @fastify/rate-limit                                             |
| WebSocket    | ws                                                                          |
| Database     | SQLite (better-sqlite3)                                                     |
| Validation   | Zod 4 (discriminated unions on triggers,                                    |
|              | workflow steps, path policy)                                                |
| Tests (unit) | Vitest 4 + @testing-library/react                                           |
| Tests (e2e)  | Playwright (Electron driver)                                                |
| A11y Tests   | jest-axe (WCAG 2.1 AA)                                                      |
| Linting      | ESLint 10 + Prettier                                                        |
| Service      | node-windows                                                                |
| Scheduler    | node-cron                                                                   |
| File Watcher | chokidar                                                                    |
| Legacy keys  | Node.js crypto: AES-256-GCM decrypt, only for the one-shot keytar migration |
| AI key store | keytar (OS keyring, DPAPI on Windows)                                       |
| Regex safety | safe-regex2 (ReDoS prevention)                                              |
| Email        | nodemailer                                                                  |
| CLI          | commander + chalk + cli-table3                                              |
| i18n         | react-i18next                                                               |
| Renderer bdl | Vite 8 (Rolldown codeSplitting groups) + React.lazy                         |
| Installer    | electron-builder 26 (NSIS, AppImage, deb)                                   |
| Auto-Update  | electron-updater                                                            |
