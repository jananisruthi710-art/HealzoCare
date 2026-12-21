# ZoroCare AI Assistant — V2.0
Complete standalone local corporate healthcare chatbot, with a dark ZoroCare-themed dashboard demonstration and a bottom-right floating assistant. This replaces the previous full-screen CareBot UI; the PDF, service catalogue and SQLite assignment workflow are preserved.

## Run on Windows
1. Extract the entire ZIP. Open the extracted folder (the one containing package.json and server.mjs) in VS Code.
2. Node.js 24 or newer is required. In the VS Code terminal run:
   ```powershell
   npm install
   npm start
   ```
   Alternatively double-click start-windows.bat. Internet is required on initial dependency installation.
3. Open http://127.0.0.1:3210 in your browser. Keep the terminal running. No admin token or API key is required.
4. Click the purple **Ask ZoroCare AI** button at the bottom-right.
5. If the port is already in use, use a different port:
   ```powershell
   $env:PORT=3211
   npm start
   ```
   Then open http://127.0.0.1:3211. Do not start another instance on the same port.

## Test workflow
- Employee Onboarding → Use sample employee PDF, or upload the included samples/sample_employee_list.pdf → “Could you please choose your company?” → choose one of the five companies → review/select employees → choose a health package → Continue to assignment review → Yes, assign.
- Health Packages → choose a package → Assign to employees → upload PDF → choose company → review → Yes, assign.
- Care Programs → Mental Wellness → Counselling Session → Request Care Program → upload PDF → choose company → review → Yes, assign.
- Assignment History shows the saved records. Repeating the same company/employee/service combination skips that duplicate.
- Click the paperclip to start PDF upload, minimize/close to hide the panel and reopen to resume the conversation. The + icon starts a new conversation.
- Free-text navigation supports phrases such as “show health packages”, “mental wellness”, “upload PDF”, “history” and yes/no at the confirmation step.

## PDF support
The original sample PDF is unchanged. Text-based PDFs with Employee ID and Name columns, up to 5 MB, 30 pages and 1,000 rows. IDs must contain a digit. Ambiguous rows and repeated IDs are excluded and reported for review; no OCR or insurer verification is performed. The employee list is extracted locally and is not sent to an AI service. Only use synthetic employee data in this demo.

## Catalogue and data
Edit catalogue.json to configure company names, package names and care programme options. The listed company names and package examples are illustrative, not confirmed partnerships or actual commercial offerings. The local database is data/carebot.sqlite. Keep this folder for persistence; if upgrading an existing local installation, stop its server before copying the data folder into the new project. Back up the previous data first.

## Architecture and website integration
- public/index.html contains the responsive floating widget and demonstration corporate workspace. It is served with a session token by server.mjs. It is not intended to run by double-clicking the HTML.
- server.mjs provides session-protected same-origin HTTP endpoints for the PDF upload, catalogue, assignments, history and guided chat.
- SQLite persists confirmed assignments. PDF.js extracts selectable text.
- The chatbot uses deterministic guided conversation and keyword navigation. Optional local Ollama intent classification can be used by setting $env:OLLAMA_MODEL="qwen2.5:0.5b" in PowerShell before npm start if that model is installed. It receives typed queries only (do not enter sensitive information). Ollama is not required and not live-tested.

The demo does NOT connect to the live ZoroCare dashboard, insurer records, or provider bookings. To integrate into the actual React/Node site, mount the widget in the corporate/admin dashboard, scope its styles, adapt its routes to the real backend and enforce corporate administrator authentication, tenant-scoped authorization, consent, secure file handling, retention and audit controls. Do not expose bulk employee upload or assignment history to normal individual users.

## Tests
Run npm test. The tests exercise real PDF extraction and API calls, explicit confirmation, duplicates, persisted history, and simulated UI interactions (floating widget controls, PDF attachment, care program flow, company choices, and assignment confirmation). The complete browser visual test could not run in the development environment because a Chromium executable was unavailable. Windows execution has not been tested in this environment.
