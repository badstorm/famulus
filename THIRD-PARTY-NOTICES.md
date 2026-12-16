# Third-party notices

Famulus is Apache-2.0. The container image and the npm package redistribute the components below, each under its
own license; their license texts ship inside the image with the packages (`/usr/local/lib/node_modules`,
`/app/node_modules`, `/usr/share/doc`).

## Run in the image

| Component | License | Copyright / source | Role |
|---|---|---|---|
| pi (`@earendil-works/pi-coding-agent`, `pi-ai`, `pi-telemetry`) | MIT | the pi authors — github.com/earendil-works/pi | the agent |
| PI Web (`@jmfederico/pi-web`) | MIT | © 2026 Federico Jaramillo Martinez — github.com/jmfederico/pi-web | agent workspace and sessions |
| Node.js 22, Debian trixie base | MIT and Debian package licenses | the Node.js and Debian projects | runtime |
| PGlite (`@electric-sql/pglite`) | Apache-2.0 or PostgreSQL License; the PostgreSQL it compiles: PostgreSQL License | ElectricSQL — github.com/electric-sql/pglite; the PostgreSQL Global Development Group | embedded database |
| tini, ripgrep, fd | MIT; MIT/Unlicense; MIT/Apache-2.0 | Debian packages | init, search tools for pi |

## Document tools (`tools/`)

| Component | License |
|---|---|
| tesseract.js | Apache-2.0 |
| `@tesseract.js-data/ita`, `@tesseract.js-data/eng` (Tesseract language data) | MIT package; data Apache-2.0 (tesseract-ocr/tessdata) |
| pdfjs-dist | Apache-2.0 |
| @napi-rs/canvas | MIT |
| xlsx (SheetJS CE) | Apache-2.0 |
| exceljs | MIT |
| pdfkit | MIT |
| docx | MIT |
| mammoth | BSD-2-Clause |

## Web UI (served from the image, no CDN)

| Component | License |
|---|---|
| Bootstrap 5.3.3 | MIT |
| Bootstrap Icons 1.11.3 | MIT |
| htmx 2.0.3 | 0BSD |

## Node dependencies

The npm dependencies in `package-lock.json` (Fastify, imapflow, mailparser, nodemailer, pg, winston, nunjucks and
their transitive dependencies) are under permissive licenses: MIT, Apache-2.0, BSD-2/3-Clause, ISC, BlueOak-1.0.0,
0BSD, MIT-0, Unlicense, and `(MIT OR EUPL-1.1+)` taken as MIT. To list them: `npx license-checker --production`.
